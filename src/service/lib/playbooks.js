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
  const rowNames = new Set((snapshot?.statusRows ?? []).map(r => r.name));
  for (const [name, f] of Object.entries(snapshot?.fleet ?? {})) {
    if (f.appId && !observed.has(f.appId)) unknown.push(`daemon_not_observed:${name}`);
    // A registered bot that `status` did not yield a row for would otherwise be
    // outside the plan and the post-restart verification.
    if (f.appId && snapshot?.statusOk && !rowNames.has(name)) unknown.push(`status_row_missing:${name}`);
  }
  // Reverse direction: every observed daemon must belong to a known bot, or
  // the restart could leave it out of the plan and of the verification.
  for (const u of unmappedDaemons(snapshot)) unknown.push(`observe_daemon_unmapped:${u}`);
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

/**
 * Observed daemons that cannot be tied to a bot. observe identifies a daemon
 * only by its Feishu appId, so the mapping goes through fleet-state. When
 * fleet-state lists no bot at all, appIds cannot be mapped and only the count
 * can be compared: more observed daemons than bot rows in `status` (any
 * status; a stopped bot still has a row) means at least one daemon is outside
 * every known set.
 * @returns {string[]} appIds, `duplicate:<appId>`, or `count:<observed>/<rows>` without fleet-state
 */
export function unmappedDaemons(snapshot) {
  const daemons = snapshot?.observe?.daemons ?? [];
  const fleetAppIds = new Set(Object.values(snapshot?.fleet ?? {}).map(f => f.appId).filter(Boolean));
  // Two daemons for one app (an old process that survived next to its
  // replacement) cannot both be the bot the verification checks.
  const seen = new Set();
  const duplicates = [];
  for (const d of daemons) {
    if (d.larkAppId && seen.has(d.larkAppId)) duplicates.push(`duplicate:${d.larkAppId}`);
    seen.add(d.larkAppId);
  }
  if (fleetAppIds.size > 0) {
    return [...daemons.map(d => d.larkAppId).filter(id => !id || !fleetAppIds.has(id)).map(id => id ?? 'none'), ...duplicates];
  }
  const rows = (snapshot?.statusRows ?? []).length;
  return [...(daemons.length > rows ? [`count:${daemons.length}/${rows}`] : []), ...duplicates];
}

/**
 * Bots a restart must bring back: every bot row seen before the restart plus
 * every fleet-state entry with an appId. Verification is checked against this
 * set, never against whichever rows happen to be visible afterwards.
 */
export function expectedBots(snapshot) {
  const names = new Set((snapshot?.statusRows ?? []).map(r => r.name));
  for (const [name, f] of Object.entries(snapshot?.fleet ?? {})) if (f.appId) names.add(name);
  // Observed daemons join through their appId; unmapped ones refuse the plan
  // in restartSafety instead of being silently dropped here.
  const byAppId = new Map(Object.entries(snapshot?.fleet ?? {}).filter(([, f]) => f.appId).map(([name, f]) => [f.appId, name]));
  for (const d of snapshot?.observe?.daemons ?? []) if (byAppId.has(d.larkAppId)) names.add(byAppId.get(d.larkAppId));
  return [...names].sort();
}

/**
 * Per-bot problems of a post-restart snapshot; empty means verified.
 * @returns {{name:string, why:'missing'|'not_replaced'|'not_online'|'not_connected'|'unmapped_daemon'}[]}
 */
export function restartProblems(expected, before, rows, after = null) {
  const byName = new Map(rows.map(r => [r.name, r]));
  const problems = [];
  for (const name of expected) {
    const row = byName.get(name);
    if (!row) problems.push({ name, why: 'missing' });
    else if (row.pid == null || row.pid === before.get(name)) problems.push({ name, why: 'not_replaced' });
    else if (row.status !== 'online') problems.push({ name, why: 'not_online' });
    else if (row.ws.state !== 'connected') problems.push({ name, why: 'not_connected' });
  }
  // A daemon observed after the restart that maps to no bot is outside the
  // verified set; never report the fleet verified while one exists.
  if (after) for (const u of unmappedDaemons(after)) problems.push({ name: u, why: 'unmapped_daemon' });
  return problems;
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
    // A plan made while a restart runs would describe a fleet in flux.
    if (applying) return { ok: false, reason: 'apply_in_progress' };
    const snap = await fresh();
    // An apply may have started while this plan was collecting; its snapshot
    // is pre-restart, so issuing a token from it would invite a second restart.
    if (applying) return { ok: false, reason: 'apply_in_progress' };
    if (snap.failed) return { ok: false, reason: 'state_unknown', detail: [`collection_failed: ${redact(snap.error)}`] };
    const safety = restartSafety(snap, getIncidents());
    const plan = {
      playbook: 'restart_daemon',
      steps: ['re-check fleet state', 'botmux restart', 'poll until every bot runs a new process and is online + connected', 'record result'],
      bots: expectedBots(snap),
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

  async function verifyRestart(expected, before, startedAt, windowMs = VERIFY_TIMEOUT_MS) {
    const deadline = now() + windowMs;
    let last = null;
    let problems = expected.map(name => ({ name, why: 'missing' }));
    while (now() < deadline) {
      await sleep(5_000);
      last = await fresh();
      // observe must be readable too: without it an unmapped daemon is invisible.
      if (last.failed || last.now <= startedAt || !last.statusOk || !last.observe?.ok) continue;
      problems = restartProblems(expected, before, last.statusRows, last);
      if (expected.length > 0 && problems.length === 0) return { verified: true, rows: last.statusRows, problems };
    }
    return { verified: false, rows: last?.statusRows ?? [], problems };
  }

  /**
   * Synchronous part of an apply: validate and consume the one-time token and
   * take the single in-flight slot. Cheap, so the HTTP route can answer at
   * once and run the slow part as a background job.
   * @returns {{ok:true, entry:object}|{ok:false, reason:string}}
   */
  function claimRestart(token) {
    const entry = outstanding;
    if (!entry || entry.token !== token || entry.playbook !== 'restart_daemon' || entry.expiresAt < now()) {
      return { ok: false, reason: 'invalid_or_expired_token' };
    }
    if (applying) return { ok: false, reason: 'apply_in_progress' };
    outstanding = null;
    applying = true;
    return { ok: true, entry };
  }

  /** Slow part of an apply; releases the in-flight slot when done. */
  async function executeRestart(entry, actor) {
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
      const expected = expectedBots(recheck);
      safeAudit(store, { playbook: 'restart_daemon', actor, outcome: 'started' });
      const startedAt = now();
      const res = await run(paths.bin, ['restart'], 120_000);
      // Verify even when the command failed or timed out: the fleet may be
      // half-restarted and the user needs the observed state, not a guess.
      const v = await verifyRestart(expected, before, startedAt, res.ok ? VERIFY_TIMEOUT_MS : VERIFY_AFTER_FAILURE_MS);
      if (!res.ok) {
        safeAudit(store, { playbook: 'restart_daemon', actor, outcome: 'command_failed', code: res.code, stderr: redact(res.stderr.slice(-300)), verified: v.verified });
        return { ok: false, reason: 'command_failed', code: res.code, verified: v.verified, rows: v.rows, problems: v.problems };
      }
      if (v.verified) {
        safeAudit(store, { playbook: 'restart_daemon', actor, outcome: 'verified', bots: expected.length });
        return { ok: true, verified: true, bots: expected.length };
      }
      safeAudit(store, { playbook: 'restart_daemon', actor, outcome: 'unverified', rows: v.rows, problems: v.problems });
      return { ok: false, reason: 'not_verified_within_timeout', rows: v.rows, problems: v.problems };
    } finally {
      applying = false;
    }
  }

  async function applyRestart(token, actor) {
    const claim = claimRestart(token);
    return claim.ok ? executeRestart(claim.entry, actor) : claim;
  }

  return {
    list: () => [{ id: 'restart_daemon', mode: 'confirm', description: 'Restart the botmux daemon fleet; refused while any turn may be interrupted or state is unknown' }],
    dryRun: id => (id === 'restart_daemon' ? planRestart() : Promise.resolve({ ok: false, reason: 'unknown_playbook' })),
    apply: (id, token, actor) => (id === 'restart_daemon' ? applyRestart(token, actor) : Promise.resolve({ ok: false, reason: 'unknown_playbook' })),
    /** Split apply for background jobs: `claim` is synchronous, `execute` is the slow part. */
    claim: (id, token) => (id === 'restart_daemon' ? claimRestart(token) : { ok: false, reason: 'unknown_playbook' }),
    execute: (id, entry, actor) => (id === 'restart_daemon' ? executeRestart(entry, actor) : Promise.resolve({ ok: false, reason: 'unknown_playbook' })),
  };
}
