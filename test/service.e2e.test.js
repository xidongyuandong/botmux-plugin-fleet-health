// End-to-end: the built service process + a fake botmux binary.
// Run after `npm run build` (the npm test script does this).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FLEET_NAMED, STATUS_HEALTHY } from './fixtures.js';

const TOKEN = 'e2e-host-token-0123456789abcdef';

const here = dirname(fileURLToPath(import.meta.url));
const serverJs = join(here, '..', 'dist', 'service', 'server.js');
const fake = join(here, 'fake-botmux.mjs');
chmodSync(fake, 0o755);

const STATUS_STOPPED = STATUS_HEALTHY.replace(/\d+(\s+)online(\s+0\s+-\s+3\.59\.40\s+)connected/g, '-$1stopped$2offline');
const STATUS_RESTARTED = STATUS_HEALTHY.replace('16165', '26165').replace('16168', '26168');
const children = [];
after(() => { for (const c of children) c.kill('SIGTERM'); });

function freePort() {
  return new Promise(resolve => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

function sessionObs(turn) {
  return {
    schemaVersion: 1, observedAt: Date.now(),
    daemons: [{ larkAppId: 'cli_b', probe: { status: 'ok' }, sessions: [] }, { larkAppId: 'cli_a', probe: { status: 'ok' }, sessions: turn ? [{
      identity: { sessionId: 'real-turn-1', larkAppId: 'cli_a', botName: 'bot-a' }, cli: { id: 'codex' },
      backend: { type: 'tmux', sessionName: 'bmx-real' }, liveness: 'alive', turn,
      queued: false, closed: false, lastActivityAt: Date.now() - 30_000, rawStatus: turn,
    }] : [] }],
  };
}

async function startService(scenario, { token = TOKEN, fleet } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'health-e2e-'));
  mkdirSync(join(dir, 'logs'));
  writeFileSync(join(dir, 'logs', 'daemon-0-err.log'), '');
  if (fleet) writeFileSync(join(dir, 'fleet-state.json'), JSON.stringify({ procs: Object.entries(fleet).map(([name, f]) => ({ name, ...f })) }));
  const scenarioFile = join(dir, 'scenario.json');
  writeFileSync(scenarioFile, JSON.stringify(scenario));
  const port = await freePort();
  const child = spawn(process.execPath, [serverJs], {
    env: { ...process.env, PORT: String(port), BOTMUX_BIN: fake, BOTMUX_HEALTH_ROOT: dir, BOTMUX_PLUGIN_HOME: dir,
      FAKE_BOTMUX_SCENARIO: scenarioFile, BOTMUX_HEALTH_INTERVAL_MS: '600000',
      // Injected by the host plugin supervisor; the Dashboard proxy forwards it as a Bearer token.
      BOTMUX_PLUGIN_CARD_ACTION_TOKEN: token ?? '' },
    stdio: 'ignore',
  });
  children.push(child);
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(`${base}/health`); if (r.ok) break; } catch { /* starting */ }
    await new Promise(r => setTimeout(r, 100));
  }
  const api = async (path, body) => (await fetch(`${base}${path}`, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body),
  })).json();
  return { api, dir, scenarioFile, child, port };
}

test('e2e: healthy fleet -> no incidents; check endpoint returns summary', async () => {
  const { api } = await startService({ status: STATUS_HEALTHY, observe: sessionObs(null) });
  const s = await api('/api/check', {});
  assert.equal(s.statusOk, true);
  assert.equal(s.openIncidents, 0);
  assert.equal(s.bots.length, 2);
});

test('e2e: stopped daemons -> critical incidents with restart suggestion', async () => {
  const { api } = await startService({ status: STATUS_STOPPED, observe: sessionObs(null) });
  await api('/api/check', {});
  const { incidents } = await api('/api/incidents');
  assert.ok(incidents.length >= 2);
  assert.ok(incidents.every(i => i.kind === 'bot_offline' && i.severity === 'critical' && i.suggestedPlaybook === 'restart_daemon'));
});

test('e2e: restart is refused while a real turn runs and never invokes botmux restart', async () => {
  const { api, scenarioFile } = await startService({ status: STATUS_HEALTHY, observe: sessionObs('working') });
  const plan = await api('/api/playbooks/restart_daemon/dry-run', {});
  assert.equal(plan.ok, false);
  assert.equal(plan.reason, 'active_turns');
  assert.equal(plan.plan.blocking[0].sessionId, 'real-turn-1');
  const forged = await api('/api/playbooks/restart_daemon/apply', { token: 'forged' });
  assert.equal(forged.reason, 'token_required');
  const wellFormed = await api('/api/playbooks/restart_daemon/apply', { token: 'a'.repeat(32) });
  assert.equal(wellFormed.reason, 'invalid_or_expired_token');
  assert.ok(!readFileSync(`${scenarioFile}.calls`, 'utf8').includes('restart'));
});

test('e2e: offline fleet -> dry-run -> apply -> verified by observation -> incident resolves', { timeout: 60_000 }, async () => {
  const { api, scenarioFile, dir } = await startService({
    status: STATUS_STOPPED, observe: sessionObs(null),
    afterRestart: { status: STATUS_RESTARTED },
  });
  await api('/api/check', {});
  assert.ok((await api('/api/state')).openIncidents > 0);
  const plan = await api('/api/playbooks/restart_daemon/dry-run', {});
  assert.equal(plan.ok, true);
  const res = await api('/api/playbooks/restart_daemon/apply', { token: plan.token, actor: 'e2e' });
  assert.equal(res.ok, true);
  assert.equal(res.verified, true);
  assert.ok(existsSync(`${scenarioFile}.restarted`));
  await api('/api/check', {});
  assert.equal((await api('/api/state')).openIncidents, 0);
  const audit = (await api('/api/audit')).entries.map(e => e.outcome ?? e.event);
  assert.ok(audit.includes('started') && audit.includes('verified'));
  assert.ok(readFileSync(join(dir, 'state', 'audit.jsonl'), 'utf8').includes('"actor":"dashboard-admin"'));
});

test('e2e: failing restart command is reported, not claimed', { timeout: 60_000 }, async () => {
  const { api } = await startService({ status: STATUS_STOPPED, observe: sessionObs(null), restartExit: 3 });
  const plan = await api('/api/playbooks/restart_daemon/dry-run', {});
  const res = await api('/api/playbooks/restart_daemon/apply', { token: plan.token });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'command_failed');
});

test('e2e: service is not reachable on a LAN address', async t => {
  const lan = Object.values(networkInterfaces()).flat().find(a => a && a.family === 'IPv4' && !a.internal);
  if (!lan) return t.skip('no non-loopback IPv4 interface');
  const { api, port } = await startService({ status: STATUS_HEALTHY, observe: sessionObs(null) });
  assert.equal((await api('/health')).ok, true);
  await assert.rejects(fetch(`http://${lan.address}:${port}/health`, { signal: AbortSignal.timeout(3_000) }));
});

test('e2e [review#1]: a failed daemon probe refuses the restart plan', async () => {
  const obs = sessionObs(null);
  obs.daemons.push({ larkAppId: 'cli_b', probe: { status: 'timeout' }, sessions: [] });
  const { api } = await startService({ status: STATUS_STOPPED, observe: obs });
  const plan = await api('/api/playbooks/restart_daemon/dry-run', {});
  assert.equal(plan.reason, 'state_unknown');
  assert.ok(plan.plan.unknown.includes('probe_failed:cli_b'));
});

test('e2e [review#12]: foreign Host header is refused (DNS rebinding)', async () => {
  const { port } = await startService({ status: STATUS_HEALTHY, observe: sessionObs(null) });
  const http = await import('node:http');
  const code = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/api/state', headers: { host: `evil.example:${port}` } }, r => { r.resume(); resolve(r.statusCode); }).on('error', reject);
  });
  assert.equal(code, 421);
});

test('e2e [review#12]: invalid JSON body and null body are handled', async () => {
  const { port } = await startService({ status: STATUS_HEALTHY, observe: sessionObs(null) });
  const headers = { authorization: `Bearer ${TOKEN}` };
  const bad = await fetch(`http://127.0.0.1:${port}/api/playbooks/restart_daemon/apply`, { method: 'POST', headers, body: '{nope' });
  assert.equal(bad.status, 400);
  const nul = await fetch(`http://127.0.0.1:${port}/api/playbooks/restart_daemon/apply`, { method: 'POST', headers, body: 'null' });
  assert.equal((await nul.json()).reason, 'token_required');
});

// ---- market#7 review -------------------------------------------------------

test('e2e [market#7 P2-1]: mutating routes require the host Bearer token; reads stay open', async () => {
  const { port, scenarioFile } = await startService({ status: STATUS_STOPPED, observe: sessionObs(null) });
  const base = `http://127.0.0.1:${port}`;
  const post = (path, headers = {}) => fetch(`${base}${path}`, { method: 'POST', headers, body: '{}' });
  for (const path of ['/api/check', '/api/playbooks/restart_daemon/dry-run', '/api/playbooks/restart_daemon/apply', '/api/incidents/x/ack']) {
    assert.equal((await post(path)).status, 401, `${path} without Authorization`);
    assert.equal((await post(path, { authorization: 'Bearer wrong-token-0123456789abcdefgh' })).status, 401, `${path} wrong token`);
  }
  assert.equal((await fetch(`${base}/api/state`)).status, 200);
  assert.equal((await post('/api/check', { authorization: `Bearer ${TOKEN}` })).status, 200);
  assert.ok(!readFileSync(`${scenarioFile}.calls`, 'utf8').includes('restart'));
});

test('e2e [market#7 P2-1]: without a host token every mutating route fails closed', async () => {
  const { port } = await startService({ status: STATUS_STOPPED, observe: sessionObs(null) }, { token: null });
  const r = await fetch(`http://127.0.0.1:${port}/api/playbooks/restart_daemon/dry-run`, {
    method: 'POST', headers: { authorization: 'Bearer ' }, body: '{}',
  });
  assert.equal(r.status, 503);
  assert.equal((await r.json()).reason, 'auth_not_configured');
});

test('e2e [market#7 P2-3]: periodic checks read `observe --active`; restart re-checks read the full list', async () => {
  const { api, scenarioFile } = await startService({ status: STATUS_STOPPED, observe: sessionObs(null) });
  await api('/api/check', {});
  await api('/api/playbooks/restart_daemon/dry-run', {});
  const observeCalls = readFileSync(`${scenarioFile}.calls`, 'utf8').split('\n').filter(l => l.startsWith('observe'));
  assert.ok(observeCalls.includes('observe --active'));
  assert.ok(observeCalls.includes('observe'));
  assert.ok(!observeCalls.some(l => l.includes('--include-task')));
});

const NAMED_BEFORE = `supervisor 在线 (pid 1, 自 2026-12-04T03:47:01.351Z)
  NAME                  PID  STATUS        ↺  EXIT  VERSION  LARK WS
  botmux-0            16165  online        0  -     3.59.40  connected attempts=1 last-inbound=—
  botmux-dashboard    16185  online        0  -     -        —
  botmux-claude       16170  online        0  -     3.59.40  connected attempts=1 last-inbound=—
`;
const NAMED_FLEET = { 'botmux-0': FLEET_NAMED['botmux-0'], 'botmux-claude': FLEET_NAMED['botmux-claude'], 'botmux-dashboard': FLEET_NAMED['botmux-dashboard'] };
const namedObs = () => ({
  schemaVersion: 1, observedAt: Date.now(),
  daemons: ['cli_0', 'cli_claude'].map(larkAppId => ({ larkAppId, probe: { status: 'ok' }, sessions: [] })),
});

test('e2e [market#7 P1]: the built service monitors and plans custom-named bots, not infrastructure rows', async () => {
  // The unverified-after-restart path is covered in playbooks.test.js; here the
  // real service would wait its full 3-minute verification window.
  const { api } = await startService({ status: NAMED_BEFORE, observe: namedObs() }, { fleet: NAMED_FLEET });
  const state = await api('/api/check', {});
  assert.deepEqual(state.bots.map(b => b.name), ['botmux-0', 'botmux-claude']);
  const plan = await api('/api/playbooks/restart_daemon/dry-run', {});
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.plan.bots, ['botmux-0', 'botmux-claude']);
});
