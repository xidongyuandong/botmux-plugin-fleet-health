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
import { STATUS_HEALTHY } from './fixtures.js';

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

async function startService(scenario) {
  const dir = mkdtempSync(join(tmpdir(), 'health-e2e-'));
  mkdirSync(join(dir, 'logs'));
  writeFileSync(join(dir, 'logs', 'daemon-0-err.log'), '');
  const scenarioFile = join(dir, 'scenario.json');
  writeFileSync(scenarioFile, JSON.stringify(scenario));
  const port = await freePort();
  const child = spawn(process.execPath, [serverJs], {
    env: { ...process.env, PORT: String(port), BOTMUX_BIN: fake, BOTMUX_HEALTH_ROOT: dir, BOTMUX_PLUGIN_HOME: dir,
      FAKE_BOTMUX_SCENARIO: scenarioFile, BOTMUX_HEALTH_INTERVAL_MS: '600000' },
    stdio: 'ignore',
  });
  children.push(child);
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(`${base}/health`); if (r.ok) break; } catch { /* starting */ }
    await new Promise(r => setTimeout(r, 100));
  }
  const api = async (path, body) => (await fetch(`${base}${path}`, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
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
  const bad = await fetch(`http://127.0.0.1:${port}/api/playbooks/restart_daemon/apply`, { method: 'POST', body: '{nope' });
  assert.equal(bad.status, 400);
  const nul = await fetch(`http://127.0.0.1:${port}/api/playbooks/restart_daemon/apply`, { method: 'POST', body: 'null' });
  assert.equal((await nul.json()).reason, 'token_required');
});
