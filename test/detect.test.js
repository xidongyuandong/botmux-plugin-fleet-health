import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyPane, detect, reconcile } from '../src/service/lib/detect.js';
import { parseStatusText } from '../src/service/lib/parse.js';
import {
  HOUR, NOW, PANE_CLAUDE_BUSY, PANE_CLAUDE_IDLE, PANE_CODEX_IDLE, STALE_IDS, STATUS_CONNECTING, STATUS_HEALTHY, STATUS_STOPPED,
  observeIncident20261204, panesForStale,
} from './fixtures.js';

function snap(over = {}) {
  return { now: NOW, statusOk: true, statusRows: parseStatusText(STATUS_HEALTHY), observe: { ok: true, daemons: [] }, panes: {}, logFaults: [], binaryVersion: '3.59.40', ...over };
}

test('pane: codex finished turn is idle', () => assert.equal(classifyPane(PANE_CODEX_IDLE), 'idle'));
test('pane: claude spinner wins over visible ❯ composer', () => assert.equal(classifyPane(PANE_CLAUDE_BUSY, 'claude-code'), 'busy'));
test('pane: claude idle composer', () => assert.equal(classifyPane(PANE_CLAUDE_IDLE, 'claude-code'), 'idle'));
test('pane [review#4]: other claude spinner glyphs are busy', () => {
  for (const g of ['✻', '✶', '✢', '✽']) assert.equal(classifyPane(PANE_CLAUDE_BUSY.replace('✳', g), 'claude-code'), 'busy', g);
});
test('pane [review#4]: a bare prompt line without the CLI footer is not idle', () => {
  assert.equal(classifyPane('some output\n>\n', 'codex'), 'unknown');
  assert.equal(classifyPane('some output\n❯\n', 'claude-code'), 'unknown');
});
test('pane: unknown CLI is never idle', () => assert.equal(classifyPane(PANE_CODEX_IDLE, 'kimi'), 'unknown'));
test('pane: missing capture is unknown', () => assert.equal(classifyPane(null), 'unknown'));

test('replay 2026-12-04: exactly the 6 stale sessions are confirmed stale_working (2 checks)', () => {
  const s0 = snap({ observe: observeIncident20261204(), panes: panesForStale() });
  const first = detect(s0);
  assert.ok(first.incidents.filter(i => i.kind === 'stale_working').every(i => !i.evidence.confirmed && i.evidence.awaitingSecondCheck));
  const { incidents } = detect({ ...s0, now: NOW + 60_000 }, first.next);
  const stale = incidents.filter(i => i.kind === 'stale_working');
  assert.deepEqual(stale.map(i => i.subject).sort(), [...STALE_IDS].sort());
  assert.ok(stale.every(i => i.evidence.confirmed && i.severity === 'warning' && i.suggestedPlaybook === 'restart_daemon'));
  // The 3 genuinely running turns (<2h) never become incidents.
  for (const real of ['90a39d94', '648a395f', '1f15fdf3']) assert.ok(!incidents.some(i => i.subject === real));
});

test('stale candidate without pane evidence stays unconfirmed and has no repair', () => {
  const { incidents } = detect(snap({ observe: observeIncident20261204(), panes: {} }));
  const stale = incidents.filter(i => i.kind === 'stale_working');
  assert.equal(stale.length, 6);
  assert.ok(stale.every(i => !i.evidence.confirmed && i.severity === 'info' && i.suggestedPlaybook === null));
});

test('stale candidate with a background job is not confirmed', () => {
  const panes = panesForStale();
  panes['bmx-f588aac6'] = { text: PANE_CODEX_IDLE, backgroundJobs: 1 };
  const s0 = snap({ observe: observeIncident20261204(), panes });
  const { incidents } = detect({ ...s0, now: NOW + 60_000 }, detect(s0).next);
  assert.equal(incidents.find(i => i.subject === 'f588aac6').evidence.confirmed, false);
});

test('healthy fleet: no incidents', () => {
  const { incidents } = detect(snap({ observe: { ok: true, daemons: [{ sessions: [] }] } }));
  assert.deepEqual(incidents, []);
});

test('connecting is tolerated during the grace period, then reported', () => {
  const rows = parseStatusText(STATUS_CONNECTING);
  const first = detect(snap({ statusRows: rows }));
  assert.ok(!first.incidents.some(i => i.kind === 'bot_offline'));
  const later = detect(snap({ now: NOW + 4 * 60_000, statusRows: rows }), first.next);
  assert.ok(later.incidents.some(i => i.kind === 'bot_offline' && i.subject === 'botmux-0'));
});

test('stopped daemon is critical bot_offline', () => {
  const { incidents } = detect(snap({ statusRows: parseStatusText(STATUS_STOPPED) }));
  assert.ok(incidents.some(i => i.kind === 'bot_offline' && i.severity === 'critical'));
});

test('restart counter increase is crash_loop; attempts jump is reconnect storm', () => {
  const prev = { botSince: { 'botmux-1': { state: 'connected', since: NOW - HOUR, attempts: 1, restarts: 0 } } };
  const { incidents } = detect(snap({ statusRows: parseStatusText(STATUS_CONNECTING) }), prev);
  assert.ok(incidents.some(i => i.kind === 'crash_loop' && i.subject === 'botmux-1'));
  assert.ok(incidents.some(i => i.kind === 'ws_reconnect_storm' && i.subject === 'botmux-1'));
});

test('status failure and unknown observe are reported, not treated as healthy (after 2 checks)', () => {
  const bad = snap({ statusOk: false, statusRows: [], observe: { ok: false, reason: 'observe_schema_2', daemons: [] } });
  const first = detect(bad);
  assert.deepEqual(first.incidents.map(i => i.kind), ['monitor_degraded']);
  const second = detect(bad, first.next);
  assert.deepEqual(second.incidents.map(i => i.kind).sort(), ['observe_unavailable', 'transport_down']);
});

test('one interrupted collection (host sleep) does not raise transport_down [shadow-run 2026-12-05/06]', () => {
  const ok = detect(snap());
  const blip = detect(snap({ statusOk: false, statusRows: [], observe: { ok: false, reason: 'observe_failed', daemons: [] } }), ok.next);
  assert.ok(!blip.incidents.some(i => i.kind === 'transport_down' || i.kind === 'observe_unavailable'));
  assert.equal(blip.incidents.find(i => i.kind === 'monitor_degraded').severity, 'info');
  const recovered = detect(snap(), blip.next);
  assert.deepEqual(recovered.incidents, []);
  assert.equal(recovered.next.statusFailStreak, 0);
});

test('version drift between running daemon and installed binary', () => {
  const { incidents } = detect(snap({ binaryVersion: '3.60.0' }));
  assert.ok(incidents.some(i => i.kind === 'version_drift'));
});

test('submit_unconfirmed is informational (2026-12-04 false alarms were delivered)', () => {
  const { incidents } = detect(snap({ logFaults: [{ kind: 'submit_unconfirmed', file: 'daemon-6-err.log', offsetStart: 166343 }] }));
  const i = incidents.find(x => x.kind === 'submit_unconfirmed');
  assert.equal(i.severity, 'info');
});

test('error burst threshold', () => {
  const few = detect(snap({ logFaults: [{ kind: 'error', file: 'a.log', count: 2 }] }));
  const many = detect(snap({ logFaults: [{ kind: 'error', file: 'a.log', count: 9 }] }));
  assert.equal(few.incidents.length, 0);
  assert.equal(many.incidents[0].kind, 'log_error_burst');
});

test('queued input without progress', () => {
  const observe = { ok: true, daemons: [{ sessions: [{ sessionId: 'q1', liveness: 'alive', turn: 'idle', queued: true, closed: false, lastActivityAt: NOW - HOUR }] }] };
  const { incidents } = detect(snap({ observe }));
  assert.equal(incidents[0].kind, 'queue_blocked');
});

test('reconcile keeps firstSeenAt, resolves vanished incidents, reopens returning ones', () => {
  const a = { fingerprint: 'x:1', kind: 'x', subject: '1', severity: 'info' };
  const r1 = reconcile([], [a], 1);
  assert.equal(r1[0].isNew, true);
  const r2 = reconcile(r1, [a], 2);
  assert.equal(r2[0].firstSeenAt, 1);
  assert.equal(r2[0].isNew, false);
  const r3 = reconcile(r2, [], 3);
  assert.equal(r3[0].status, 'resolved');
  const r4 = reconcile(r3, [a], 4);
  assert.equal(r4[0].status, 'open');
  assert.equal(r4[0].isNew, true);
  assert.equal(r4[0].firstSeenAt, 4);
});

test('one-shot log incidents stay open until TTL, then resolve', () => {
  const { incidents } = detect(snap({ logFaults: [{ kind: 'submit_unconfirmed', file: 'd.log', offsetStart: 7 }] }));
  const r1 = reconcile([], incidents, NOW);
  const r2 = reconcile(r1, [], NOW + 60_000);
  assert.equal(r2[0].status, 'open');
  const r3 = reconcile(r2, [], NOW + 25 * HOUR);
  assert.equal(r3[0].status, 'resolved');
});

test('stale is not confirmed if lastActivityAt changed between checks [review#4]', () => {
  const s0 = snap({ observe: observeIncident20261204(), panes: panesForStale() });
  const first = detect(s0);
  const moved = observeIncident20261204();
  moved.daemons[0].sessions[0].lastActivityAt -= 1;
  const { incidents } = detect(snap({ observe: moved, panes: panesForStale() }), first.next);
  assert.equal(incidents.find(i => i.subject === 'f588aac6').evidence.confirmed, false);
});

test('status failure keeps status-derived incidents open [review#7]', () => {
  const offline = detect(snap({ statusRows: parseStatusText(STATUS_STOPPED) }));
  const r1 = reconcile([], offline.incidents, NOW);
  const failed = detect(snap({ statusOk: false, statusRows: [] }), offline.next);
  assert.deepEqual(failed.next.botSince, offline.next.botSince);
  const r2 = reconcile(r1, failed.incidents, NOW + 60_000, { frozenKinds: failed.frozenKinds });
  assert.equal(r2.find(i => i.kind === 'bot_offline').status, 'open');
});

test('two quiet checks seconds apart do not confirm stale [re-review A]', () => {
  const s0 = snap({ observe: observeIncident20261204(), panes: panesForStale() });
  const first = detect(s0);
  const quick = detect({ ...s0, now: NOW + 5_000 }, first.next);
  assert.ok(quick.incidents.filter(i => i.kind === 'stale_working').every(i => !i.evidence.confirmed));
  const later = detect({ ...s0, now: NOW + 61_000 }, quick.next);
  assert.ok(later.incidents.filter(i => i.kind === 'stale_working').every(i => i.evidence.confirmed));
});
