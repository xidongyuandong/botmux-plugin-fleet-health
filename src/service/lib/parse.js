// Parsers for botmux CLI output. Pure functions: no I/O, safe to unit test.

const STATUS_ROW = /^\s+(botmux-\d+)\s+(\d+|-)\s+(\S+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/;

/**
 * Parse `botmux status` text into per-daemon rows. Only `botmux-<n>` rows are
 * bot daemons; dashboard / topic-index rows are ignored. Unknown layout yields
 * an empty list so callers report `unknown`, never `healthy`.
 */
export function parseStatusText(text) {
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
  return rows;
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
