import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { detect, reconcile } from '../src/service/lib/detect.js';
import { parseStatusText } from '../src/service/lib/parse.js';
import { createPlaybooks, restartSafety } from '../src/service/lib/playbooks.js';
import { createStore } from '../src/service/lib/store.js';
import { NOW, STATUS_HEALTHY, observeIncident20261204, panesForStale } from './fixtures.js';

const FLEET = { 'botmux-0': { appId: 'cli_app_a', restarts: 0 }, 'botmux-1': { appId: 'cli_app_b', restarts: 0 } };

function incidentSnap() {
  return { now: NOW, statusOk: true, statusRows: parseStatusText(STATUS_HEALTHY), fleet: FLEET, observe: observeIncident20261204(), panes: panesForStale(), logFaults: [] };
}

/** Two consecutive checks, as the service would run them, then reconcile. */
function confirmedIncidents(snap) {
  const first = detect(snap);
  return reconcile([], detect({ ...snap, now: NOW + 60_000 }, first.next).incidents, NOW + 60_000);
}

const ids = list => list.map(b => b.sessionId.slice(0, 8)).sort();

test('guard: real turns block, confirmed stale sessions do not', () => {
  const snap = incidentSnap();
  assert.deepEqual(ids(restartSafety(snap, confirmedIncidents(snap)).blocking), ['1f15fdf3', '648a395f', '90a39d94']);
});

test('guard: after real turns finish only confirmed stale remain -> safe', () => {
  const snap = incidentSnap();
  for (const s of snap.observe.daemons[0].sessions) if (s.lastActivityAt > NOW - 3600_000) s.turn = 'idle';
  const r = restartSafety(snap, confirmedIncidents(snap));
  assert.equal(r.safe, true, JSON.stringify(r));
});

test('guard: stale seen in only one check is not excluded', () => {
  const snap = incidentSnap();
  for (const s of snap.observe.daemons[0].sessions) if (s.lastActivityAt > NOW - 3600_000) s.turn = 'idle';
  const once = reconcile([], detect(snap).incidents, NOW);
  assert.equal(restartSafety(snap, once).blocking.length, 6);
});

test('guard [review#1]: a failed daemon probe makes the state unknown', () => {
  const snap = incidentSnap();
  snap.observe.daemons.push({ larkAppId: 'cli_app_b', probeOk: false, sessions: [] });
  const r = restartSafety(snap, []);
  assert.equal(r.safe, false);
  assert.ok(r.unknown.includes('probe_failed:cli_app_b'));
});

test('guard [review#1]: a running bot missing from observe makes the state unknown', () => {
  const snap = { ...incidentSnap(), fleet: { ...FLEET, 'botmux-1': { appId: 'cli_missing', restarts: 0 } } };
  assert.ok(restartSafety(snap, []).unknown.includes('daemon_not_observed:botmux-1'));
});

test('guard [review#3]: queued input blocks even on a confirmed stale session', () => {
  const snap = incidentSnap();
  const incidents = confirmedIncidents(snap);
  snap.observe.daemons[0].sessions.find(s => s.sessionId.startsWith('f588aac6')).queued = true;
  const r = restartSafety(snap, incidents);
  assert.ok(r.blocking.some(b => b.sessionId.startsWith('f588aac6') && b.why === 'queued_input'));
});

test('guard [review#3]: unknown turn or unproven liveness blocks', () => {
  const base = { now: NOW, statusOk: true, statusRows: [], fleet: {}, observe: { ok: true, daemons: [{ larkAppId: 'a', probeOk: true, sessions: [
    { sessionId: 'u1', liveness: 'alive', turn: 'unknown', queued: false, closed: false },
    { sessionId: 'u2', liveness: 'starting', turn: 'idle', queued: false, closed: false },
    { sessionId: 'ok1', liveness: 'not_running', turn: 'unknown', queued: false, closed: false },
    { sessionId: 'ok2', liveness: 'alive', turn: 'working', queued: true, closed: true },
  ] }] } };
  const r = restartSafety(base, []);
  assert.deepEqual(r.blocking.map(b => [b.sessionId, b.why]), [['u1', 'turn_state_unknown'], ['u2', 'liveness_not_proven']]);
});

// ---- apply flow --------------------------------------------------------

function harness({ views, runResult = { ok: true, code: 0, stdout: '', stderr: '' }, runDelayMs = 0 }) {
  const store = createStore(mkdtempSync(join(tmpdir(), 'health-store-')));
  const calls = [];
  let i = 0;
  let clock = NOW;
  const now = () => (clock += 1_000);
  const pb = createPlaybooks({
    run: async (cmd, args) => { calls.push(args); if (runDelayMs) await new Promise(r => setTimeout(r, runDelayMs)); return runResult; },
    paths: { bin: '/fake/botmux' },
    store,
    collectFresh: async () => {
      const v = views[Math.min(i++, views.length - 1)];
      if (v instanceof Error) throw v;
      return { ...v(), now: now() };
    },
    getIncidents: () => [],
    now,
    sleep: async () => {},
  });
  return { pb, calls, store };
}

const rows = pidBase => parseStatusText(STATUS_HEALTHY).map((r, n) => ({ ...r, pid: pidBase + n }));
const view = ({ pids = 100, sessions = [], probeOk = true } = {}) => () => ({
  statusOk: true, statusRows: rows(pids), fleet: {},
  observe: { ok: true, daemons: [{ larkAppId: 'a', probeOk, sessions }, { larkAppId: 'b', probeOk: true, sessions: [] }] }, panes: {},
});
const busy = view({ sessions: [{ sessionId: 'r1', liveness: 'alive', turn: 'working', queued: false, closed: false }] });

test('apply without a valid dry-run token runs nothing', async () => {
  const { pb, calls } = harness({ views: [view()] });
  assert.equal((await pb.apply('restart_daemon', 'f'.repeat(32), 't')).reason, 'invalid_or_expired_token');
  assert.equal(calls.length, 0);
});

test('dry-run refuses when collection fails (no stale fallback) [review#2]', async () => {
  const { pb } = harness({ views: [new Error('timeout')] });
  assert.equal((await pb.dryRun('restart_daemon')).reason, 'state_unknown');
});

test('a turn that starts between dry-run and apply blocks the restart', async () => {
  const { pb, calls, store } = harness({ views: [view(), busy] });
  const plan = await pb.dryRun('restart_daemon');
  const r = await pb.apply('restart_daemon', plan.token, 't');
  assert.equal(r.reason, 'active_turns');
  assert.equal(calls.length, 0);
  assert.equal(store.readAudit().at(-1).outcome, 'blocked_at_apply');
});

test('a failing re-check at apply refuses instead of using old data [review#2]', async () => {
  const { pb, calls } = harness({ views: [view(), new Error('observe timeout')] });
  const plan = await pb.dryRun('restart_daemon');
  assert.equal((await pb.apply('restart_daemon', plan.token, 't')).reason, 'state_unknown');
  assert.equal(calls.length, 0);
});

test('only one outstanding token; a newer dry-run invalidates the older one [review#5]', async () => {
  const { pb } = harness({ views: [view(), view(), view(), view({ pids: 200 })] });
  const first = await pb.dryRun('restart_daemon');
  const second = await pb.dryRun('restart_daemon');
  assert.equal((await pb.apply('restart_daemon', first.token, 't')).reason, 'invalid_or_expired_token');
  assert.equal((await pb.apply('restart_daemon', second.token, 't')).ok, true);
});

test('concurrent applies cannot both restart [review#5]', async () => {
  const { pb, calls } = harness({ views: [view(), view(), view({ pids: 200 })], runDelayMs: 20 });
  const plan = await pb.dryRun('restart_daemon');
  const [a, b] = await Promise.all([pb.apply('restart_daemon', plan.token, 't'), pb.apply('restart_daemon', plan.token, 't')]);
  assert.equal([a, b].filter(r => r.ok).length, 1);
  assert.deepEqual(calls, [['restart']]);
});

test('verification requires replaced processes, not just healthy rows [review#6]', async () => {
  // Same pids after restart (old daemons still up) -> never verified.
  const { pb } = harness({ views: [view(), view()] });
  const plan = await pb.dryRun('restart_daemon');
  const r = await pb.apply('restart_daemon', plan.token, 't');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'not_verified_within_timeout');
});

test('successful restart is verified by new pids + online + connected', async () => {
  const { pb, calls, store } = harness({ views: [view(), view(), view({ pids: 500 })] });
  const plan = await pb.dryRun('restart_daemon');
  const r = await pb.apply('restart_daemon', plan.token, 't');
  assert.deepEqual(calls, [['restart']]);
  assert.equal(r.verified, true);
  assert.deepEqual(store.readAudit().map(e => e.outcome), ['started', 'verified']);
});

test('failed restart command still reports the observed fleet state [review#11]', async () => {
  const { pb, store } = harness({ views: [view(), view(), view({ pids: 700 })], runResult: { ok: false, code: 'ETIMEDOUT', stdout: '', stderr: 'token=abcdef123 boom' } });
  const plan = await pb.dryRun('restart_daemon');
  const r = await pb.apply('restart_daemon', plan.token, 't');
  assert.equal(r.reason, 'command_failed');
  assert.equal(r.verified, true);
  assert.equal(store.readAudit().at(-1).outcome, 'command_failed');
});

test('guard [re-review B]: without fleet-state, fewer observed daemons than running bots is unknown', () => {
  const snap = { ...incidentSnap(), fleet: {} };
  snap.observe.daemons.pop(); // STATUS_HEALTHY has 2 online bot daemons; observe now has 1.
  assert.ok(restartSafety(snap, []).unknown.some(u => u.startsWith('daemon_count_mismatch')));
});

// ---- market#7 review: verification must cover the authoritative bot set ----

const NAMED_TEXT = `  NAME                  PID  STATUS        ↺  EXIT  VERSION  LARK WS
  botmux-0              100  online        0  -     3.59.40  connected attempts=1 last-inbound=—
  botmux-1              101  online        0  -     3.59.40  connected attempts=1 last-inbound=—
  botmux-claude         300  online        0  -     3.59.40  connected attempts=1 last-inbound=—
  botmux-dashboard      400  online        0  -     -        —
`;
const NAMED_FLEET = {
  'botmux-0': { appId: 'cli_0' }, 'botmux-1': { appId: 'cli_1' }, 'botmux-claude': { appId: 'cli_c' },
  'botmux-dashboard': { appId: null },
};
const DAEMONS = ['cli_0', 'cli_1', 'cli_c'].map(larkAppId => ({ larkAppId, probeOk: true, sessions: [] }));
const namedView = ({ pids = {}, drop = [], fleet = NAMED_FLEET } = {}) => () => ({
  statusOk: true,
  statusRows: parseStatusText(NAMED_TEXT, { fleet })
    .filter(r => !drop.includes(r.name))
    .map(r => (r.name in pids ? { ...r, pid: pids[r.name] } : r)),
  fleet,
  observe: { ok: true, daemons: DAEMONS }, panes: {},
});

test('verify [market#7 P1-1]: a custom-named bot whose pid did not change is not verified', async () => {
  const { pb, store } = harness({ views: [namedView(), namedView(), namedView({ pids: { 'botmux-0': 200, 'botmux-1': 201 } })] });
  const plan = await pb.dryRun('restart_daemon');
  assert.deepEqual(plan.plan.bots.sort(), ['botmux-0', 'botmux-1', 'botmux-claude']);
  const r = await pb.apply('restart_daemon', plan.token, 't');
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'not_verified_within_timeout');
  assert.deepEqual(r.problems, [{ name: 'botmux-claude', why: 'not_replaced' }]);
  assert.equal(store.readAudit().at(-1).outcome, 'unverified');
});

test('verify [market#7 P1-2]: a bot row missing after restart is not verified, even if the rest is healthy', async () => {
  const after = namedView({ pids: { 'botmux-0': 200, 'botmux-1': 201, 'botmux-claude': 301 }, drop: ['botmux-1'] });
  const { pb } = harness({ views: [namedView(), namedView(), after] });
  const plan = await pb.dryRun('restart_daemon');
  const r = await pb.apply('restart_daemon', plan.token, 't');
  assert.equal(r.ok, false);
  assert.deepEqual(r.problems, [{ name: 'botmux-1', why: 'missing' }]);
});

test('verify [market#7 P1-2]: without fleet-state, the pre-restart rows are the expected set', async () => {
  const after = namedView({ pids: { 'botmux-0': 200, 'botmux-claude': 301 }, drop: ['botmux-1'], fleet: {} });
  const { pb } = harness({ views: [namedView({ fleet: {} }), namedView({ fleet: {} }), after] });
  const plan = await pb.dryRun('restart_daemon');
  const r = await pb.apply('restart_daemon', plan.token, 't');
  // Without fleet-state the vanished row's daemon, still observed, is also
  // reported as unaccounted for (3 observed daemons, 2 online rows).
  assert.deepEqual(r.problems, [{ name: 'botmux-1', why: 'missing' }, { name: 'count:3/2', why: 'unmapped_daemon' }]);
});

test('verify [market#7]: every expected bot replaced, online and connected -> verified with the full count', async () => {
  const after = namedView({ pids: { 'botmux-0': 200, 'botmux-1': 201, 'botmux-claude': 301 } });
  const { pb } = harness({ views: [namedView(), namedView(), after] });
  const plan = await pb.dryRun('restart_daemon');
  const r = await pb.apply('restart_daemon', plan.token, 't');
  assert.deepEqual(r, { ok: true, verified: true, bots: 3 });
});

test('guard [market#7]: a fleet-state bot without a status row makes the state unknown', () => {
  const snap = namedView({ drop: ['botmux-claude'] })();
  assert.ok(restartSafety(snap, []).unknown.includes('status_row_missing:botmux-claude'));
  // Infrastructure entries (no appId) are not expected to have a bot row.
  assert.ok(!restartSafety(namedView()(), []).unknown.some(u => u.startsWith('status_row_missing')));
});

// ---- market#7 re-review of v0.1.1: observe-only daemons ----------------------

const withOrphan = (v, id = 'cli_extra_orphan') => () => {
  const snap = v();
  return { ...snap, observe: { ...snap.observe, daemons: [...snap.observe.daemons, { larkAppId: id, probeOk: true, sessions: [] }] } };
};

test('guard [market#7 P1-4]: an observed daemon that maps to no fleet bot makes the state unknown', () => {
  const r = restartSafety(withOrphan(namedView())(), []);
  assert.equal(r.safe, false);
  assert.ok(r.unknown.includes('observe_daemon_unmapped:cli_extra_orphan'), JSON.stringify(r.unknown));
  assert.ok(restartSafety(namedView()(), []).safe, 'fully mapped fleet stays safe');
});

test('guard [market#7 P1-4]: without fleet-state, more observed daemons than bot rows is unknown', () => {
  const snap = withOrphan(namedView({ fleet: {} }))();
  assert.ok(restartSafety(snap, []).unknown.includes('observe_daemon_unmapped:count:4/3'));
});

test('verify [market#7 P1-4]: reviewer sequence - observe-only daemon never yields verified and restart is not run', async () => {
  const after = namedView({ pids: { 'botmux-0': 200, 'botmux-1': 201, 'botmux-claude': 301 } });
  const { pb, calls } = harness({ views: [withOrphan(namedView()), withOrphan(namedView()), withOrphan(after)] });
  const plan = await pb.dryRun('restart_daemon');
  assert.equal(plan.ok, false);
  assert.equal(plan.reason, 'state_unknown');
  assert.equal(calls.length, 0);
});

test('verify [market#7 P1-4]: a daemon that appears unmapped only after the restart is a problem, not verified', async () => {
  const after = namedView({ pids: { 'botmux-0': 200, 'botmux-1': 201, 'botmux-claude': 301 } });
  const { pb } = harness({ views: [namedView(), namedView(), withOrphan(after)] });
  const plan = await pb.dryRun('restart_daemon');
  const r = await pb.apply('restart_daemon', plan.token, 't');
  assert.equal(r.ok, false);
  assert.deepEqual(r.problems, [{ name: 'cli_extra_orphan', why: 'unmapped_daemon' }]);
});

test('verify [market#7 P1-4]: observe unreadable after the restart is not verified', async () => {
  const after = namedView({ pids: { 'botmux-0': 200, 'botmux-1': 201, 'botmux-claude': 301 } });
  const blind = () => ({ ...after(), observe: { ok: false, reason: 'observe_failed', daemons: [] } });
  const { pb } = harness({ views: [namedView(), namedView(), blind] });
  const plan = await pb.dryRun('restart_daemon');
  assert.equal((await pb.apply('restart_daemon', plan.token, 't')).ok, false);
});

test('plan [market#7 P1-4]: expected bots include fleet names joined through observed appIds', async () => {
  const { pb } = harness({ views: [namedView()] });
  assert.deepEqual((await pb.dryRun('restart_daemon')).plan.bots, ['botmux-0', 'botmux-1', 'botmux-claude']);
});

// ---- market#7 P1-5: claim/execute split for background jobs ------------------

test('claim [market#7 P1-5]: claim is synchronous, single-use, and blocks a second apply and a new dry run', async () => {
  const after = namedView({ pids: { 'botmux-0': 200, 'botmux-1': 201, 'botmux-claude': 301 } });
  const { pb, calls } = harness({ views: [namedView(), namedView(), after] });
  const plan = await pb.dryRun('restart_daemon');
  const claim = pb.claim('restart_daemon', plan.token);
  assert.equal(claim.ok, true);
  assert.equal(pb.claim('restart_daemon', plan.token).reason, 'invalid_or_expired_token');
  assert.equal((await pb.dryRun('restart_daemon')).reason, 'apply_in_progress');
  assert.deepEqual(await pb.execute('restart_daemon', claim.entry, 't'), { ok: true, verified: true, bots: 3 });
  assert.equal(calls.filter(a => a[0] === 'restart').length, 1);
});

test('plan [review v0.1.2]: a dry run that finishes after an apply started issues no token', async () => {
  const after = namedView({ pids: { 'botmux-0': 200, 'botmux-1': 201, 'botmux-claude': 301 } });
  const { pb } = harness({ views: [namedView(), namedView(), after] });
  const planA = await pb.dryRun('restart_daemon');
  // Second dry run is still collecting when the apply claims the slot.
  const origDry = pb.dryRun('restart_daemon');
  const claim = pb.claim('restart_daemon', planA.token);
  assert.equal(claim.ok, true);
  const planB = await origDry;
  assert.equal(planB.reason, 'apply_in_progress');
  assert.equal(planB.token, undefined);
  await pb.execute('restart_daemon', claim.entry, 't');
});

test('guard [review v0.1.2]: two observed daemons for one app make the state unknown', () => {
  const r = restartSafety(withOrphan(namedView(), 'cli_0')(), []);
  assert.ok(r.unknown.includes('observe_daemon_unmapped:duplicate:cli_0'), JSON.stringify(r.unknown));
});
