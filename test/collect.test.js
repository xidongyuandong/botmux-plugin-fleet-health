import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { collect, observeArgs, resolvePaths, tmuxSocketArgs } from '../src/service/lib/collect.js';
import { checkBearer } from '../src/service/lib/auth.js';
import { STATUS_HEALTHY } from './fixtures.js';

const fake = join(dirname(fileURLToPath(import.meta.url)), 'fake-botmux.mjs');
chmodSync(fake, 0o755);

test('paths [market#7 P2-2]: root comes from the plugin home before the binary location', () => {
  const r = resolvePaths({ BOTMUX_BIN: '/opt/botmux/botmux', BOTMUX_PLUGIN_HOME: '/home/u/.botmux/plugins/fleet-health' });
  assert.equal(r.root, '/home/u/.botmux');
  assert.equal(r.logsDir, '/home/u/.botmux/logs');
  assert.equal(r.fleetState, '/home/u/.botmux/fleet-state.json');
});

test('paths: explicit override wins; standard wrapper layout is the last resort', () => {
  assert.equal(resolvePaths({ BOTMUX_BIN: '/x/bin/botmux', BOTMUX_PLUGIN_HOME: '/p/plugins/f', BOTMUX_HEALTH_ROOT: '/r' }).root, '/r');
  assert.equal(resolvePaths({ BOTMUX_BIN: '/home/u/.botmux/bin/botmux' }).root, '/home/u/.botmux');
  // BOTMUX_DATA_DIR is <config>/data, not the logs/fleet-state root.
  assert.equal(resolvePaths({ BOTMUX_BIN: '/home/u/.botmux/bin/botmux', BOTMUX_DATA_DIR: '/home/u/.botmux/data' }).root, '/home/u/.botmux');
  assert.throws(() => resolvePaths({}), /BOTMUX_BIN/);
});

test('observe [market#7 P2-3]: active list for monitoring, full list for restart checks, never --include-task', () => {
  assert.deepEqual(observeArgs('active'), ['observe', '--active']);
  assert.deepEqual(observeArgs(undefined), ['observe', '--active']);
  assert.deepEqual(observeArgs('full'), ['observe']);
});

test('observe [market#7 P2-3]: an oversized observe output is reported as observe_too_large', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'health-collect-'));
  const scenario = join(dir, 'scenario.json');
  const sessions = Array.from({ length: 200 }, (_, i) => ({ identity: { sessionId: `s${i}` }, liveness: 'not_running', closed: false }));
  writeFileSync(scenario, JSON.stringify({ status: STATUS_HEALTHY, observe: { schemaVersion: 1, daemons: [{ larkAppId: 'a', probe: { status: 'ok' }, sessions }] } }));
  process.env.FAKE_BOTMUX_SCENARIO = scenario;
  try {
    const paths = { bin: fake, fleetState: join(dir, 'missing.json') };
    const snap = await collect(paths, { staleWorkingMs: 3_600_000, observeScope: 'full', observeMaxBuffer: 1024 });
    assert.equal(snap.observe.ok, false);
    assert.equal(snap.observe.reason, 'observe_too_large');
    assert.equal(snap.statusOk, true);
    const ok = await collect(paths, { staleWorkingMs: 3_600_000, observeScope: 'full' });
    assert.equal(ok.observe.ok, true);
  } finally {
    delete process.env.FAKE_BOTMUX_SCENARIO;
  }
});

test('tmux [market#7 P3]: socket follows BOTMUX_TMUX_SOCKET like the host', () => {
  assert.deepEqual(tmuxSocketArgs({}), ['-L', 'botmux']);
  assert.deepEqual(tmuxSocketArgs({ BOTMUX_TMUX_SOCKET: 'team-a' }), ['-L', 'team-a']);
  assert.deepEqual(tmuxSocketArgs({ BOTMUX_TMUX_SOCKET: 'default' }), []);
  assert.deepEqual(tmuxSocketArgs({ BOTMUX_TMUX_SOCKET: '../evil' }), ['-L', 'botmux']);
});

test('auth [market#7 P2-1]: Bearer check is exact and fails closed without a configured token', () => {
  assert.equal(checkBearer('Bearer abc123', 'abc123'), 'ok');
  assert.equal(checkBearer('Bearer abc124', 'abc123'), 'unauthorized');
  assert.equal(checkBearer('Bearer abc1234', 'abc123'), 'unauthorized');
  assert.equal(checkBearer('abc123', 'abc123'), 'unauthorized');
  assert.equal(checkBearer(undefined, 'abc123'), 'unauthorized');
  assert.equal(checkBearer('Bearer abc123', ''), 'not_configured');
  assert.equal(checkBearer('Bearer abc123', undefined), 'not_configured');
});
