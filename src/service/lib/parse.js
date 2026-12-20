// Parsers for botmux CLI output. Pure functions: no I/O, safe to unit test.

// Bot daemons are `botmux-<name>`: onboarding numbers them (`botmux-0`) but a
// user-chosen name is first class (`botmux-claude`, `botmux-Claude-Neon`,
// `botmux-客服一号`). The name class matches the host's normalizeBotProcessName
// (`[^\p{L}\p{N}_.-]+` -> `-`), so any Unicode letter or digit is allowed.
export const BOT_NAME_CHARS = '[\\p{L}\\p{N}_.-]+';
const STATUS_ROW = new RegExp(`^\\s+(botmux-${BOT_NAME_CHARS})\\s+(\\d+|-)\\s+(\\S+)\\s+(\\d+)\\s+(\\S+)\\s+(\\S+)\\s+(.*)$`, 'u');
// Supervisor-managed processes that share the prefix but are not bots.
const INFRA_NAMES = new Set(['botmux-dashboard']);

/**
 * Whether a parsed `botmux-*` row is infrastructure rather than a bot daemon.
 * fleet-state is authoritative when it knows the name: a bot has an appId.
 * Otherwise (fleet-state unreadable or lagging) known infrastructure names and
 * rows with neither a version nor a Feishu connection column are excluded.
 */
function isInfraRow(row, fleet) {
  const known = fleet?.[row.name];
  if (known) return !known.appId;
  return INFRA_NAMES.has(row.name) || (row.version == null && row.ws.state === 'unknown');
}

/**
 * Parse `botmux status` text into bot daemon rows. Infrastructure rows
 * (dashboard, topic-index) are excluded. Unknown layout yields an empty list so
 * callers report `unknown`, never `healthy`.
 * @param {string} text
 * @param {{ fleet?: Record<string, { appId: string|null }> }} [options]
 */
export function parseStatusText(text, { fleet } = {}) {
  const rows = [];
  for (const line of String(text ?? '').split('\n')) {
    const m = STATUS_ROW.exec(line);
    if (!m) continue;
    const [, name, pid, status, restarts, exit, version, ws] = m;
    rows.push({
      name,
      pid: pid === '-' ? null : Number(pid),
      status,
      restarts: Number(restarts),
      lastExit: exit === '-' ? null : exit,
      version: version === '-' ? null : version,
      ws: parseWs(ws),
    });
  }
  return rows.filter(row => !isInfraRow(row, fleet));
}

function parseWs(raw) {
  const text = raw.trim();
  const state = /^(connected|connecting|offline|disconnected)/.exec(text)?.[1] ?? 'unknown';
  const attempts = Number(/attempts=(\d+)/.exec(text)?.[1] ?? NaN);
  const lastInbound = /last-inbound=(\S+)/.exec(text)?.[1];
  return {
    state,
    attempts: Number.isFinite(attempts) ? attempts : null,
    lastInbound: lastInbound && lastInbound !== '—' ? lastInbound : null,
  };
}

export const SUPPORTED_OBSERVE_SCHEMA = 1;

/**
 * Flatten `botmux observe --include-task` JSON. A schema we do not know is
 * reported as such instead of being interpreted.
 */
export function parseObserve(json) {
  if (!json || typeof json !== 'object') return { ok: false, reason: 'observe_unparseable', daemons: [] };
  if (json.schemaVersion !== SUPPORTED_OBSERVE_SCHEMA) {
    return { ok: false, reason: `observe_schema_${json.schemaVersion}`, daemons: [] };
  }
  const daemons = (json.daemons ?? []).map(d => ({
    larkAppId: d.larkAppId,
    probeOk: d.probe?.status === 'ok',
    sessions: (d.sessions ?? []).map(s => ({
      sessionId: s.identity?.sessionId,
      larkAppId: s.identity?.larkAppId ?? d.larkAppId,
      botName: s.identity?.botName ?? null,
      cli: s.cli?.id ?? null,
      backendType: s.backend?.type ?? null,
      tmuxSession: s.backend?.sessionName ?? null,
      liveness: s.liveness,
      turn: s.turn,
      queued: s.queued === true,
      closed: s.closed === true,
      lastActivityAt: typeof s.lastActivityAt === 'number' ? s.lastActivityAt : null,
      rawStatus: s.rawStatus ?? null,
    })),
  }));
  return { ok: true, observedAt: json.observedAt ?? null, daemons };
}

/** `fleet-state.json` → { appId|name: { restarts, status } }. */
export function parseFleetState(json) {
  const out = {};
  for (const p of json?.procs ?? []) {
    out[p.name] = { appId: p.appId || null, restarts: p.restarts ?? 0, status: p.status, lastExitCode: p.lastExitCode ?? null };
  }
  return out;
}
