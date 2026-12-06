// Guarded repairs. Every repair is: dry-run (plan + one-time token) ->
// explicit apply with that token -> fresh preconditions re-checked right
// before the command -> execute -> verify by observation -> audit.
// Nothing here runs automatically. Only one apply can be in flight.
import { createHash, randomBytes } from 'node:crypto';

const TOKEN_TTL_MS = 5 * 60_000;
const VERIFY_TIMEOUT_MS = 180_000;
const VERIFY_AFTER_FAILURE_MS = 30_000;

/**
 * Restart safety of a snapshot. `unknown` lists reasons the fleet state cannot
 * be trusted (any of them refuses the restart); `blocking` lists sessions whose
 * work a restart could interrupt. Allow-list semantics: only sessions proven
 * idle, dormant, closed or confirmed-stale (without queued input) pass.
 */
export function restartSafety(snapshot, incidents) {
  const unknown = [];
  if (!snapshot?.statusOk) unknown.push('status_unavailable');
  if (!snapshot?.observe?.ok) unknown.push(`observe_unavailable:${snapshot?.observe?.reason ?? 'unknown'}`);
  const daemons = snapshot?.observe?.daemons ?? [];
  for (const d of daemons) if (!d.probeOk) unknown.push(`probe_failed:${d.larkAppId}`);
  const observed = new Set(daemons.map(d => d.larkAppId));
  for (const [name, f] of Object.entries(snapshot?.fleet ?? {})) {
    if (f.appId && !observed.has(f.appId)) unknown.push(`daemon_not_observed:${name}`);
  }
  // fleet-state.json may be unreadable; then every running bot daemon in
  // `status` must still be matched by an observed daemon.
  const runningBots = (snapshot?.statusRows ?? []).filter(r => r.status === 'online').length;
  if (snapshot?.statusOk && daemons.length < runningBots) unknown.push(`daemon_count_mismatch:${daemons.length}/${runningBots}`);
  if (snapshot?.statusOk && daemons.length === 0) unknown.push('no_daemons_observed');

  const confirmedStale = new Set((incidents ?? [])
    .filter(i => i.kind === 'stale_working' && i.status !== 'resolved' && i.evidence?.confirmed)
    .map(i => i.evidence.sessionId));
  const blocking = [];
  for (const d of daemons) {
    for (const s of d.sessions) {
      if (s.closed) continue;
      const ref = { sessionId: s.sessionId, liveness: s.liveness, turn: s.turn, queued: s.queued, bot: s.botName ?? s.larkAppId };
      if (s.queued) { blocking.push({ ...ref, why: 'queued_input' }); continue; }
      if (s.liveness === 'not_running') continue;
      if (s.liveness !== 'alive') { blocking.push({ ...ref, why: 'liveness_not_proven' }); continue; }
      if (s.turn === 'idle') continue;
      if (s.turn === 'working' && confirmedStale.has(s.sessionId)) continue;
      blocking.push({ ...ref, why: s.turn === 'working' ? 'turn_running' : 'turn_state_unknown' });
    }
  }
  return { unknown, blocking, safe: unknown.length === 0 && blocking.length === 0 };
}

/** Back-compat helper used by tests and the dashboard summary. */
export function blockingSessions(snapshot, incidents) {
  return restartSafety(snapshot, incidents).blocking;
}

function safeAudit(store, entry) {
  try { store.audit(entry); } catch { /* audit is best effort; never turn an outcome into a 500 */ }
}

/**
 * @param {object} deps
 * @param {(cmd:string,args:string[],ms?:number)=>Promise<{ok:boolean,code:any,stderr:string}>} deps.run
 * @param {()=>Promise<object>} deps.collectFresh  always performs a NEW collection; rejects on failure
 */
export function createPlaybooks({
  run, paths, store, collectFresh, getIncidents, redact = s => s,
  now = () => Date.now(),
  sleep = ms => new Promise(r => setTimeout(r, ms)),
}) {
  let outstanding = null; // single outstanding token
  let applying = false;   // single in-flight apply

  async function fresh() {
    try { return await collectFresh(); } catch (err) { return { failed: true, error: String(err?.message ?? err) }; }
  }

  async function planRestart() {
    const snap = await fresh();
    if (snap.failed) return { ok: false, reason: 'state_unknown', detail: [`collection_failed: ${redact(snap.error)}`] };
    const safety = restartSafety(snap, getIncidents());
    const plan = {
      playbook: 'restart_daemon',
      steps: ['re-check fleet state', 'botmux restart', 'poll until every bot runs a new process and is online + connected', 'record result'],
      bots: snap.statusRows.map(r => r.name),
      blocking: safety.blocking,
      unknown: safety.unknown,
    };
    if (safety.unknown.length) { outstanding = null; return { ok: false, reason: 'state_unknown', plan }; }
    if (safety.blocking.length) { outstanding = null; return { ok: false, reason: 'active_turns', plan }; }
    const token = randomBytes(16).toString('hex');
    outstanding = {
      token, playbook: 'restart_daemon', issuedAt: now(), expiresAt: now() + TOKEN_TTL_MS,
      digest: createHash('sha256').update(JSON.stringify(plan)).digest('hex'),
    };
    return { ok: true, plan, token, expiresInSec: TOKEN_TTL_MS / 1000 };
  }

  async function verifyRestart(before, startedAt, windowMs = VERIFY_TIMEOUT_MS) {
    const deadline = now() + windowMs;
    let last = null;
    while (now() < deadline) {
      await sleep(5_000);
      last = await fresh();
      if (last.failed || last.now <= startedAt || !last.statusOk || last.statusRows.length === 0) continue;
      const replaced = last.statusRows.every(r => r.pid != null && r.pid !== before.get(r.name));
      const healthy = last.statusRows.every(r => r.status === 'online' && r.ws.state === 'connected');
      if (replaced && healthy) return { verified: true, rows: last.statusRows };
    }
    return { verified: false, rows: last?.statusRows ?? [] };
  }

  async function applyRestart(token, actor) {
    const entry = outstanding;
    if (!entry || entry.token !== token || entry.playbook !== 'restart_daemon' || entry.expiresAt < now()) {
      return { ok: false, reason: 'invalid_or_expired_token' };
    }
    outstanding = null;
    if (applying) return { ok: false, reason: 'apply_in_progress' };
    applying = true;
    try {
      // Fresh collection strictly after the token was issued, immediately
      // before the command: no in-flight or cached snapshot is reused.
      const recheck = await fresh();
      if (recheck.failed || recheck.now <= entry.issuedAt) {
        safeAudit(store, { playbook: 'restart_daemon', actor, outcome: 'blocked_at_apply', reason: 'state_unknown' });
        return { ok: false, reason: 'state_unknown' };
      }
      const safety = restartSafety(recheck, getIncidents());
      if (!safety.safe) {
        safeAudit(store, { playbook: 'restart_daemon', actor, outcome: 'blocked_at_apply', blocking: safety.blocking, unknown: safety.unknown });
        return { ok: false, reason: safety.unknown.length ? 'state_unknown' : 'active_turns', blocking: safety.blocking, unknown: safety.unknown };
      }
      const before = new Map(recheck.statusRows.map(r => [r.name, r.pid]));
      safeAudit(store, { playbook: 'restart_daemon', actor, outcome: 'started' });
      const startedAt = now();
      const res = await run(paths.bin, ['restart'], 120_000);
      // Verify even when the command failed or timed out: the fleet may be
      // half-restarted and the user needs the observed state, not a guess.
      const v = await verifyRestart(before, startedAt, res.ok ? VERIFY_TIMEOUT_MS : VERIFY_AFTER_FAILURE_MS);
      if (!res.ok) {
        safeAudit(store, { playbook: 'restart_daemon', actor, outcome: 'command_failed', code: res.code, stderr: redact(res.stderr.slice(-300)), verified: v.verified });
        return { ok: false, reason: 'command_failed', code: res.code, verified: v.verified, rows: v.rows };
      }
      if (v.verified) {
        safeAudit(store, { playbook: 'restart_daemon', actor, outcome: 'verified', bots: v.rows.length });
        return { ok: true, verified: true, bots: v.rows.length };
      }
      safeAudit(store, { playbook: 'restart_daemon', actor, outcome: 'unverified', rows: v.rows });
      return { ok: false, reason: 'not_verified_within_timeout', rows: v.rows };
    } finally {
      applying = false;
    }
  }

  return {
    list: () => [{ id: 'restart_daemon', mode: 'confirm', description: 'Restart the botmux daemon fleet; refused while any turn may be interrupted or state is unknown' }],
    dryRun: id => (id === 'restart_daemon' ? planRestart() : Promise.resolve({ ok: false, reason: 'unknown_playbook' })),
    apply: (id, token, actor) => (id === 'restart_daemon' ? applyRestart(token, actor) : Promise.resolve({ ok: false, reason: 'unknown_playbook' })),
  };
}
