// Collector: the only module that talks to botmux / tmux. Read-only.
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseFleetState, parseObserve, parseStatusText } from './parse.js';
import { redact } from './redact.js';

const DEFAULT_MAX_BUFFER = 32 * 1024 * 1024;
// A full `observe` (restart re-check) lists every non-closed session ever kept;
// give it headroom, and report an overflow as such instead of a generic failure.
export const OBSERVE_FULL_MAX_BUFFER = 128 * 1024 * 1024;

function run(cmd, args, timeoutMs = 25_000, maxBuffer = DEFAULT_MAX_BUFFER) {
  return new Promise(resolve => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err?.code ?? 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

/**
 * Paths derived from the host-injected environment; never hard-coded.
 * Root precedence: explicit BOTMUX_HEALTH_ROOT, then the config directory two
 * levels above the host-provided plugin home (`<config>/plugins/<id>`), then
 * the standard wrapper layout (`<config>/bin/botmux`). BOTMUX_DATA_DIR is
 * `<config>/data` and is deliberately not used.
 */
export function resolvePaths(env = process.env) {
  const bin = env.BOTMUX_BIN;
  if (!bin) throw new Error('BOTMUX_BIN is not set; the service must run under the botmux plugin supervisor');
  const root = env.BOTMUX_HEALTH_ROOT
    ?? (env.BOTMUX_PLUGIN_HOME ? join(env.BOTMUX_PLUGIN_HOME, '..', '..') : join(bin, '..', '..'));
  return { bin, root, logsDir: join(root, 'logs'), fleetState: join(root, 'fleet-state.json') };
}

const TMUX_SOCKET_NAME = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * tmux server selection matching the host (`BOTMUX_TMUX_SOCKET`): unset uses
 * the dedicated `botmux` socket, `default` the default server, and an invalid
 * value falls back to `botmux` rather than guessing.
 */
export function tmuxSocketArgs(env = process.env) {
  const raw = String(env.BOTMUX_TMUX_SOCKET ?? '').trim();
  if (raw === 'default') return [];
  const valid = TMUX_SOCKET_NAME.test(raw) && raw !== '.' && raw !== '..';
  return ['-L', valid ? raw : 'botmux'];
}

// The agent CLI itself: descend into it (jobs are its children) but do not count it.
const CLI_BINARIES = new Set(['codex', 'claude']);
// Tool servers the CLI keeps alive: neither counted nor descended into.
const SERVER_BINARIES = new Set(['codekingy', 'SkyComputerUseClient', 'node_repl']);
const SCRIPT_RUNNERS = new Set(['node', 'bun', 'python', 'python3', 'deno']);
const SERVER_SCRIPT = /(?:^|[-_/])mcp(?:[-_.]|$)|mcp-server|code-review-graph|server\.mjs$/i;

/**
 * Role of a process from its argv, by executable/script basename only, so a
 * real job like `npm run claude-build` is never mistaken for the CLI.
 * @returns {'cli'|'server'|'job'}
 */
export function processRole(command) {
  const argv = String(command ?? '').trim().split(/\s+/);
  const exe = basename(argv[0] ?? '');
  if (CLI_BINARIES.has(exe)) return 'cli';
  if (SERVER_BINARIES.has(exe) || /^codex-(?:darwin|linux)/.test(exe)) return exe.startsWith('codex-') ? 'cli' : 'server';
  if (exe === 'botmux' && argv[1] === 'mcp') return 'server';
  if (SCRIPT_RUNNERS.has(exe)) {
    const script = basename(argv.find((a, i) => i > 0 && !a.startsWith('-')) ?? '');
    if (/^codex(?:\.js)?$/.test(script) || script === 'cli.js' && /claude-code/.test(command)) return 'cli';
    if (SERVER_SCRIPT.test(script)) return 'server';
  }
  return 'job';
}

/** Count background jobs under a pane: descendants that are neither the CLI nor its tool servers. */
async function backgroundJobCount(panePid) {
  const ps = await run('ps', ['-ax', '-o', 'pid=,ppid=,command=']);
  if (!ps.ok) return null;
  const children = new Map();
  const cmd = new Map();
  for (const line of ps.stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const [, pid, ppid, command] = m;
    cmd.set(pid, command);
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  let count = 0;
  const stack = [...(children.get(String(panePid)) ?? [])];
  while (stack.length) {
    const pid = stack.pop();
    const role = processRole(cmd.get(pid));
    if (role === 'server') continue;
    if (role === 'job') count++;
    stack.push(...(children.get(pid) ?? []));
  }
  return count;
}

async function capturePane(tmuxSession) {
  const socket = tmuxSocketArgs();
  const cap = await run('tmux', [...socket, 'capture-pane', '-p', '-t', tmuxSession], 5_000);
  if (!cap.ok) return null;
  const pid = await run('tmux', [...socket, 'list-panes', '-t', tmuxSession, '-F', '#{pane_pid}'], 5_000);
  const panePid = pid.ok ? Number(pid.stdout.trim().split('\n')[0]) : NaN;
  return {
    text: cap.stdout.split('\n').slice(-30).join('\n'),
    backgroundJobs: Number.isFinite(panePid) ? await backgroundJobCount(panePid) : null,
  };
}

/**
 * `observe` arguments per scope. Detection only reads alive sessions, which
 * `--active` always keeps, so the periodic check uses it. A restart re-check
 * needs every non-closed session (queued input, unknown liveness), so it reads
 * the full list. Neither needs `--include-task`: turn/queued/liveness are base
 * fields.
 */
export function observeArgs(scope) {
  return scope === 'full' ? ['observe'] : ['observe', '--active'];
}

/**
 * Build one snapshot. Panes are captured only for stale-working candidates so
 * a healthy fleet costs two CLI calls per cycle.
 * @param {{ staleWorkingMs:number, timeoutMs?:number, observeScope?:'active'|'full', observeMaxBuffer?:number }} options
 */
export async function collect(paths, { staleWorkingMs, timeoutMs = 25_000, observeScope = 'active', observeMaxBuffer }) {
  const now = Date.now();
  const maxBuffer = observeMaxBuffer ?? (observeScope === 'full' ? OBSERVE_FULL_MAX_BUFFER : DEFAULT_MAX_BUFFER);
  const [status, observe, version] = await Promise.all([
    run(paths.bin, ['status'], timeoutMs),
    run(paths.bin, observeArgs(observeScope), timeoutMs, maxBuffer),
    run(paths.bin, ['--version'], 10_000),
  ]);
  let observeParsed = { ok: false, reason: observe.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'observe_too_large' : 'observe_failed', daemons: [] };
  if (observe.ok) {
    try { observeParsed = parseObserve(JSON.parse(observe.stdout)); } catch { observeParsed = { ok: false, reason: 'observe_unparseable', daemons: [] }; }
  }
  let fleet = {};
  try { fleet = parseFleetState(JSON.parse(readFileSync(paths.fleetState, 'utf8'))); } catch { /* optional */ }

  const panes = {};
  for (const d of observeParsed.daemons) {
    for (const s of d.sessions) {
      const candidate = s.liveness === 'alive' && s.turn === 'working' && s.backendType === 'tmux'
        && s.tmuxSession && s.lastActivityAt != null && now - s.lastActivityAt >= staleWorkingMs;
      if (candidate) panes[s.tmuxSession] = await capturePane(s.tmuxSession);
    }
  }
  const statusRows = status.ok ? parseStatusText(status.stdout, { fleet }) : [];
  return {
    now,
    statusOk: status.ok && statusRows.length > 0,
    statusError: status.ok ? null : redact(status.stderr.slice(-300)),
    statusRows,
    fleet,
    observe: observeParsed,
    panes,
    binaryVersion: version.ok ? version.stdout.trim().split(/\s+/).pop() : null,
  };
}

export { run };
