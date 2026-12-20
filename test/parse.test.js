import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseObserve, parseStatusText } from '../src/service/lib/parse.js';
import { FLEET_NAMED, STATUS_CONNECTING, STATUS_HEALTHY, STATUS_NAMED, STATUS_STOPPED } from './fixtures.js';

test('status: only bot daemon rows, with Feishu connection state', () => {
  const rows = parseStatusText(STATUS_HEALTHY);
  assert.deepEqual(rows.map(r => r.name), ['botmux-0', 'botmux-1']);
  assert.equal(rows[0].status, 'online');
  assert.equal(rows[0].version, '3.59.40');
  assert.deepEqual(rows[0].ws, { state: 'connected', attempts: 1, lastInbound: '2026-12-04T06:28:09.436Z' });
});

test('status: connecting, restarts and stopped rows', () => {
  const [a, b] = parseStatusText(STATUS_CONNECTING);
  assert.equal(a.ws.state, 'connecting');
  assert.equal(a.ws.lastInbound, null);
  assert.equal(b.restarts, 2);
  const [s] = parseStatusText(STATUS_STOPPED);
  assert.equal(s.status, 'stopped');
  assert.equal(s.pid, null);
  assert.equal(s.ws.state, 'offline');
});

test('status: unknown layout yields no rows (caller reports unknown)', () => {
  assert.deepEqual(parseStatusText('something else entirely'), []);
});

test('observe: unsupported schema is not interpreted', () => {
  const r = parseObserve({ schemaVersion: 2, daemons: [{ sessions: [{}] }] });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'observe_schema_2');
  assert.deepEqual(r.daemons, []);
});

test('observe: flattens session fields', () => {
  const r = parseObserve({
    schemaVersion: 1, observedAt: 1,
    daemons: [{ larkAppId: 'cli_x', probe: { status: 'ok' }, sessions: [{
      identity: { sessionId: 's1', larkAppId: 'cli_x', botName: 'b' }, cli: { id: 'codex' },
      backend: { type: 'tmux', sessionName: 'bmx-s1' }, liveness: 'alive', turn: 'working',
      queued: false, closed: false, lastActivityAt: 5, rawStatus: 'working',
    }] }],
  });
  assert.equal(r.ok, true);
  assert.equal(r.daemons[0].sessions[0].tmuxSession, 'bmx-s1');
  assert.equal(r.daemons[0].sessions[0].turn, 'working');
});

test('status [market#7 P1]: custom-named bot daemons are parsed, infrastructure rows are not', () => {
  const rows = parseStatusText(STATUS_NAMED);
  assert.deepEqual(rows.map(r => r.name), ['botmux-0', 'botmux-claude', 'botmux-Claude-Neon', 'botmux-aiden-x.codex']);
  const neon = rows.find(r => r.name === 'botmux-Claude-Neon');
  assert.equal(neon.status, 'stopped');
  assert.equal(neon.pid, null);
  assert.equal(neon.ws.state, 'offline');
});

test('status [market#7 P1]: fleet-state is authoritative for which rows are bots', () => {
  const fleet = { ...FLEET_NAMED, 'botmux-claude': { ...FLEET_NAMED['botmux-claude'], appId: null } };
  const rows = parseStatusText(STATUS_NAMED, { fleet });
  // An entry without appId is infrastructure even if its row looks like a bot.
  assert.deepEqual(rows.map(r => r.name), ['botmux-0', 'botmux-Claude-Neon', 'botmux-aiden-x.codex']);
  // A bot that fleet-state does not know yet is still kept (fleet-state may lag).
  assert.ok(parseStatusText(STATUS_NAMED, { fleet: { 'botmux-0': FLEET_NAMED['botmux-0'] } })
    .some(r => r.name === 'botmux-claude'));
});

test('status [market#7 P1-3]: Unicode custom names (host normalizeBotProcessName keeps \\p{L}\\p{N}) are parsed', () => {
  const text = `  NAME                         PID  STATUS   ↺  EXIT  VERSION  LARK WS
  botmux-0                   16165  online   0  -     3.59.40  connected attempts=1 last-inbound=—
  botmux-Edenx-PIA开发者-Claude  3705156  online  0  -  0.0.0  connected attempts=0 last-inbound=—
  botmux-客服一号                 77  stopped  2  1     -        offline
  botmux-dashboard           16185  online   0  -     -        —
`;
  const fleet = {
    'botmux-0': { appId: 'cli_0' }, 'botmux-Edenx-PIA开发者-Claude': { appId: 'cli_cjk' },
    'botmux-客服一号': { appId: 'cli_kf' }, 'botmux-dashboard': { appId: null },
  };
  const rows = parseStatusText(text, { fleet });
  assert.deepEqual(rows.map(r => r.name), ['botmux-0', 'botmux-Edenx-PIA开发者-Claude', 'botmux-客服一号']);
  assert.equal(rows[1].pid, 3705156);
  assert.equal(rows[2].status, 'stopped');
  // Without fleet-state the Unicode bot rows are still kept, the dashboard is not.
  assert.deepEqual(parseStatusText(text).map(r => r.name), ['botmux-0', 'botmux-Edenx-PIA开发者-Claude', 'botmux-客服一号']);
});
