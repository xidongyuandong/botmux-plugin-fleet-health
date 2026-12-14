import { createServer } from 'node:http';
import { checkBearer, SERVICE_TOKEN_ENV } from './lib/auth.js';
import { collect, resolvePaths, run } from './lib/collect.js';
import { DEFAULTS, detect, reconcile } from './lib/detect.js';
import { readNewLogLines } from './lib/logs.js';
import { createPlaybooks } from './lib/playbooks.js';
import { redact } from './lib/redact.js';
import { createStore } from './lib/store.js';

const port = Number(process.env.PORT ?? 9360);
const intervalMs = Math.max(15_000, Number(process.env.BOTMUX_HEALTH_INTERVAL_MS ?? 60_000));
const startedAt = new Date().toISOString();
const paths = resolvePaths();
const store = createStore(process.env.BOTMUX_PLUGIN_HOME ?? process.cwd());
// The Dashboard proxy always rewrites Host to 127.0.0.1:<port>; anything else
// (e.g. a DNS-rebinding page) is refused.
const ALLOWED_HOSTS = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
// Mutating routes require the host-injected token (see lib/auth.js). Read-only
// routes stay open to loopback so the host-side CLI, which does not receive the
// token, keeps working; their payloads are already redacted.
const serviceToken = process.env[SERVICE_TOKEN_ENV] ?? '';

let state = store.read('state.json', { incidents: [], detectState: {}, logCursors: {}, lastCheckAt: null });
let latest = null;
let logTail = [];
let checkError = null;
let consecutiveFailures = 0;

// Every collection runs through one serial queue, so the periodic check and a
// repair's fresh re-check never interleave their state updates.
let chain = Promise.resolve();
function enqueue(fn) {
  const p = chain.then(fn);
  chain = p.catch(() => {});
  return p;
}

async function checkOnce({ timeoutMs, observeScope } = {}) {
  const snap = await collect(paths, { ...DEFAULTS, ...(timeoutMs ? { timeoutMs } : {}), ...(observeScope ? { observeScope } : {}) });
  const logs = readNewLogLines(paths.logsDir, state.logCursors);
  const { incidents, next, frozenKinds } = detect({ ...snap, logFaults: logs.faults }, state.detectState);
  const monitorIssues = [
    ...(logs.error ? [{ kind: 'logs_unreadable', detail: logs.error }] : []),
    ...logs.notes.filter(n => n.kind !== 'log_backlog'),
  ];
  if (monitorIssues.length) {
    incidents.push({ fingerprint: 'monitor_degraded:logs', kind: 'monitor_degraded', subject: 'logs', severity: 'warning',
      summary: `log reading degraded: ${monitorIssues.map(i => i.kind).join(', ')}`, evidence: monitorIssues, suggestedPlaybook: null, sticky: false });
  }
  const merged = reconcile(state.incidents, incidents, snap.now, { frozenKinds })
    .filter(i => i.status !== 'resolved' || snap.now - (i.resolvedAt ?? 0) < 7 * 86_400_000);
  state = {
    incidents: merged, detectState: next,
    logCursors: logs.error ? state.logCursors : logs.cursors,
    lastCheckAt: new Date(snap.now).toISOString(),
  };
  store.write('state.json', state);
  latest = snap;
  checkError = null;
  consecutiveFailures = 0;
  logTail = [...logTail, ...logs.lines].slice(-300);
  // State is already committed; an audit failure must not turn this check into a failure.
  try {
    for (const i of merged.filter(x => x.isNew)) store.audit({ event: 'incident_opened', kind: i.kind, subject: i.subject, severity: i.severity });
  } catch { /* best effort */ }
  return snap;
}

function recordFailure(err) {
  checkError = redact(String(err?.message ?? err)).slice(0, 300);
  consecutiveFailures++;
  try { store.audit({ event: 'check_failed', error: checkError }); } catch { /* best effort */ }
}

let loopPending = null;
function loopCheck() {
  loopPending ??= enqueue(() => checkOnce()).catch(err => { recordFailure(err); }).finally(() => { loopPending = null; });
  return loopPending;
}

/** A brand-new collection, queued after anything in flight. Rejects on failure. */
function freshCheck({ observeScope } = {}) {
  return enqueue(() => checkOnce({ timeoutMs: observeScope === 'full' ? 20_000 : 10_000, observeScope }))
    .catch(err => { recordFailure(err); throw err; });
}

const playbooks = createPlaybooks({
  run, paths, store, redact,
  // Restart decisions need every non-closed session, not only active ones.
  collectFresh: () => freshCheck({ observeScope: 'full' }),
  getIncidents: () => state.incidents,
});

function summary() {
  const sessions = (latest?.observe?.daemons ?? []).flatMap(d => d.sessions);
  const count = {};
  for (const s of sessions) {
    const key = s.closed ? 'closed' : s.liveness !== 'alive' ? s.liveness : s.turn;
    count[key] = (count[key] ?? 0) + 1;
  }
  const ageMs = state.lastCheckAt ? Date.now() - Date.parse(state.lastCheckAt) : null;
  return {
    startedAt,
    lastCheckAt: state.lastCheckAt,
    intervalSec: intervalMs / 1000,
    checkError,
    consecutiveFailures,
    dataStale: ageMs == null || ageMs > 3 * intervalMs,
    statusOk: latest?.statusOk ?? null,
    observeOk: latest?.observe?.ok ?? null,
    binaryVersion: latest?.binaryVersion ?? null,
    bots: latest?.statusRows ?? [],
    sessionCounts: count,
    openIncidents: state.incidents.filter(i => i.status !== 'resolved').length,
  };
}

function send(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 64 * 1024) throw Object.assign(new Error('body_too_large'), { status: 413 });
  }
  if (!raw) return {};
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw Object.assign(new Error('invalid_json'), { status: 400 }); }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

const SEVERITY = { critical: 0, warning: 1, info: 2 };

const server = createServer(async (req, res) => {
  if (!ALLOWED_HOSTS.has(String(req.headers.host ?? ''))) return send(res, 421, { ok: false, reason: 'host_not_allowed' });
  const url = new URL(req.url ?? '/', 'http://localhost');
  const p = url.pathname;
  if (req.method !== 'GET') {
    const auth = checkBearer(req.headers.authorization, serviceToken);
    if (auth === 'not_configured') return send(res, 503, { ok: false, reason: 'auth_not_configured' });
    if (auth !== 'ok') return send(res, 401, { ok: false, reason: 'unauthorized' });
  }
  try {
    if (req.method === 'GET' && p === '/health') {
      return send(res, 200, { ok: true, pid: process.pid, startedAt, lastCheckAt: state.lastCheckAt, checkError, consecutiveFailures });
    }
    if (req.method === 'GET' && p === '/api/state') return send(res, 200, { ok: true, ...summary() });
    if (req.method === 'GET' && p === '/api/incidents') {
      const all = url.searchParams.get('all') === '1';
      const list = state.incidents
        .filter(i => all || i.status !== 'resolved')
        .sort((a, b) => (SEVERITY[a.severity] - SEVERITY[b.severity]) || (b.lastSeenAt - a.lastSeenAt));
      return send(res, 200, { ok: true, incidents: list });
    }
    if (req.method === 'GET' && p === '/api/logs') {
      const n = Math.min(300, Math.max(1, Number.parseInt(url.searchParams.get('n') ?? '200', 10) || 200));
      return send(res, 200, { ok: true, lines: logTail.slice(-n) });
    }
    if (req.method === 'GET' && p === '/api/audit') return send(res, 200, { ok: true, entries: store.readAudit(200) });
    if (req.method === 'GET' && p === '/api/playbooks') return send(res, 200, { ok: true, playbooks: playbooks.list() });
    if (req.method === 'POST' && p === '/api/check') {
      await readJson(req);
      try { await freshCheck(); } catch { /* reported in summary */ }
      return send(res, 200, { ok: true, ...summary() });
    }

    const ack = /^\/api\/incidents\/([^/]+)\/ack$/.exec(p);
    if (req.method === 'POST' && ack) {
      await readJson(req);
      const fp = decodeURIComponent(ack[1]);
      if (!state.incidents.some(i => i.fingerprint === fp)) return send(res, 404, { ok: false, reason: 'not_found' });
      await enqueue(() => {
        state = { ...state, incidents: state.incidents.map(i => (i.fingerprint === fp ? { ...i, status: 'acknowledged' } : i)) };
        store.write('state.json', state);
      });
      store.audit({ event: 'incident_acknowledged', fingerprint: fp });
      return send(res, 200, { ok: true });
    }
    const pb = /^\/api\/playbooks\/([a-z_]+)\/(dry-run|apply)$/.exec(p);
    if (req.method === 'POST' && pb) {
      const [, id, action] = pb;
      const body = await readJson(req);
      if (action === 'dry-run') return send(res, 200, await playbooks.dryRun(id));
      if (typeof body.token !== 'string' || !/^[0-9a-f]{32}$/.test(body.token)) return send(res, 400, { ok: false, reason: 'token_required' });
      // The actor is not client-asserted: every mutating call arrives through
      // the admin-authenticated Dashboard proxy.
      return send(res, 200, await playbooks.apply(id, body.token, 'dashboard-admin'));
    }
    return send(res, 404, { ok: false, reason: 'not_found' });
  } catch (err) {
    const status = err?.status ?? 500;
    return send(res, status, { ok: false, reason: status === 500 ? 'internal_error' : String(err.message) });
  }
});

server.listen(port, '127.0.0.1');
loopCheck();
const timer = setInterval(loopCheck, intervalMs);

function shutdown() {
  clearInterval(timer);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
