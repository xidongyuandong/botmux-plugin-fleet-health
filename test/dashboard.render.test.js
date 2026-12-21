// Renders the built dashboard bundle (the file Botmux loads) in jsdom with the
// host's React major version and a mock api.serviceFetch.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://127.0.0.1:7891/#/plugins/fleet-health' });
Object.assign(globalThis, { window: dom.window, document: dom.window.document });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
// jsdom keeps the event loop alive until its window is closed.
after(() => dom.window.close());

const React = (await import('react')).default;
const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { default: PluginDashboard } = await import('../dist/dashboard/index.js');

const BOT = (name, ws = 'connected') => ({ name, pid: 1, status: 'online', restarts: 0, lastExit: null, version: '3.59.40', ws: { state: ws, attempts: 1, lastInbound: '2026-12-04T06:28:09.436Z' } });

function mockApi(routes) {
  const calls = [];
  return {
    calls,
    api: {
      react: React,
      async serviceFetch(path, init = {}) {
        calls.push([init.method ?? 'GET', path, init.body ?? null]);
        const key = `${init.method ?? 'GET'} ${path.split('?')[0]}`;
        const body = typeof routes[key] === 'function' ? routes[key](init) : routes[key] ?? { ok: false, reason: 'not_found' };
        return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    },
  };
}

async function render(api) {
  const el = document.getElementById('root');
  const root = createRoot(el);
  await act(async () => { root.render(React.createElement(PluginDashboard, { pluginId: 'fleet-health', api })); });
  await act(async () => { await new Promise(r => setTimeout(r, 20)); });
  return { el, root };
}

const base = {
  'GET /api/state': { ok: true, lastCheckAt: '2026-12-04T07:00:00Z', intervalSec: 60, checkError: null, consecutiveFailures: 0, dataStale: false, statusOk: true, observeOk: true, binaryVersion: '3.59.40', bots: [BOT('botmux-0'), BOT('botmux-1')], sessionCounts: { idle: 2, not_running: 5 }, openIncidents: 0 },
  'GET /api/incidents': { ok: true, incidents: [] },
  'GET /api/logs': { ok: true, lines: [{ file: 'daemon-0-err.log', level: 'error', text: '[ERROR] token=[REDACTED] boom' }] },
  'GET /api/audit': { ok: true, entries: [] },
};

test('dashboard: healthy fleet renders status, bots and redacted log', async () => {
  const { api } = mockApi(base);
  const { el, root } = await render(api);
  assert.match(el.textContent, /● Healthy/);
  assert.match(el.textContent, /botmux-0/);
  assert.match(el.textContent, /No open incidents\./);
  assert.match(el.textContent, /\[REDACTED\]/);
  await act(async () => root.unmount());
});

test('dashboard: incident shows evidence, acknowledge and guarded repair', async () => {
  const stale = { fingerprint: 'stale_working:f588aac6', kind: 'stale_working', subject: 'f588aac6', severity: 'warning', status: 'open', summary: 'f588aac6 shows working with no activity for 61.2h; pane idle', evidence: { confirmed: true }, suggestedPlaybook: 'restart_daemon', firstSeenAt: 1, lastSeenAt: 2 };
  const confirmCalls = [];
  window.confirm = msg => { confirmCalls.push(msg); return true; };
  const { api, calls } = mockApi({
    ...base,
    'GET /api/state': { ...base['GET /api/state'], openIncidents: 1 },
    'GET /api/incidents': { ok: true, incidents: [stale] },
    'POST /api/playbooks/restart_daemon/dry-run': { ok: true, token: 'a'.repeat(32), plan: { steps: ['re-check fleet state', 'botmux restart'], bots: ['botmux-0'], blocking: [], unknown: [] } },
    'POST /api/playbooks/restart_daemon/apply': { ok: true, verified: true, bots: 2 },
  });
  const { el, root } = await render(api);
  assert.match(el.textContent, /1 open incident/);
  assert.match(el.textContent, /session stuck in working/);
  const repair = [...el.querySelectorAll('button')].find(b => /Repair: restart_daemon/.test(b.textContent));
  assert.ok(repair, 'repair button present');
  await act(async () => { repair.click(); await new Promise(r => setTimeout(r, 30)); });
  assert.equal(confirmCalls.length, 1, 'explicit confirmation shown before apply');
  const order = calls.filter(c => c[0] === 'POST').map(c => c[1]);
  assert.deepEqual(order, ['/api/playbooks/restart_daemon/dry-run', '/api/playbooks/restart_daemon/apply']);
  assert.match(el.textContent, /applied and verified/);
  await act(async () => root.unmount());
});

test('dashboard: declining the confirmation never calls apply', async () => {
  window.confirm = () => false;
  const stale = { fingerprint: 'x', kind: 'bot_offline', subject: 'botmux-0', severity: 'critical', status: 'open', summary: 'down', evidence: {}, suggestedPlaybook: 'restart_daemon', firstSeenAt: 1, lastSeenAt: 2 };
  const { api, calls } = mockApi({
    ...base,
    'GET /api/incidents': { ok: true, incidents: [stale] },
    'POST /api/playbooks/restart_daemon/dry-run': { ok: true, token: 'b'.repeat(32), plan: { steps: ['s'], bots: [], blocking: [], unknown: [] } },
  });
  const { el, root } = await render(api);
  const repair = [...el.querySelectorAll('button')].find(b => /Repair/.test(b.textContent));
  await act(async () => { repair.click(); await new Promise(r => setTimeout(r, 30)); });
  assert.ok(!calls.some(c => c[1].endsWith('/apply')));
  assert.match(el.textContent, /Cancelled/);
  await act(async () => root.unmount());
});

test('dashboard: refused dry-run lists unknown state and blocking sessions', async () => {
  const stale = { fingerprint: 'x', kind: 'bot_offline', subject: 'botmux-0', severity: 'critical', status: 'open', summary: 'down', evidence: {}, suggestedPlaybook: 'restart_daemon', firstSeenAt: 1, lastSeenAt: 2 };
  const { api } = mockApi({
    ...base,
    'GET /api/incidents': { ok: true, incidents: [stale] },
    'POST /api/playbooks/restart_daemon/dry-run': { ok: false, reason: 'state_unknown', plan: { blocking: [{ sessionId: 'r1abcdef00', bot: 'bot-a', why: 'turn_running' }], unknown: ['probe_failed:cli_b'] } },
  });
  const { el, root } = await render(api);
  const repair = [...el.querySelectorAll('button')].find(b => /Repair/.test(b.textContent));
  await act(async () => { repair.click(); await new Promise(r => setTimeout(r, 30)); });
  assert.match(el.textContent, /probe_failed:cli_b/);
  assert.match(el.textContent, /r1abcdef \(bot-a, turn running\)/);
  await act(async () => root.unmount());
});

test('dashboard: degraded monitor banner and service-unavailable state', async () => {
  const { api } = mockApi({ ...base, 'GET /api/state': { ...base['GET /api/state'], checkError: 'observe timeout', consecutiveFailures: 3, dataStale: true } });
  const r1 = await render(api);
  assert.match(r1.el.textContent, /Monitor degraded: last check failed \(3×\): observe timeout/);
  assert.doesNotMatch(r1.el.textContent, /● Healthy/);
  await act(async () => r1.root.unmount());

  const { api: down } = mockApi({});
  const r2 = await render(down);
  assert.match(r2.el.textContent, /Health service unavailable/);
  await act(async () => r2.root.unmount());
});

test('dashboard i18n: follows <html lang="zh-CN">, keeps raw log text, uses theme tokens', async () => {
  document.documentElement.lang = 'zh-CN';
  const stale = { fingerprint: 'stale_working:f588aac6', kind: 'stale_working', subject: 'f588aac6', severity: 'warning', status: 'open',
    summary: 'f588aac6 shows working with no activity for 61.2h; pane idle',
    evidence: { sessionId: 'f588aac6-0000', idleHours: 61.2, paneState: 'idle', confirmed: true }, suggestedPlaybook: 'restart_daemon', firstSeenAt: 1, lastSeenAt: 2 };
  const { api } = mockApi({ ...base, 'GET /api/state': { ...base['GET /api/state'], openIncidents: 1 }, 'GET /api/incidents': { ok: true, incidents: [stale] } });
  const { el, root } = await render(api);
  const text = el.textContent;
  for (const s of ['1 个未处理事件', '机器人', '飞书连接', '已连接', '事件', '[警告] 会话卡在执行中', '已 61.2 小时无活动', '（已确认卡住）', '确认', '修复：重启守护进程（先预演）', '实时守护进程日志', '审计日志']) {
    assert.ok(text.includes(s), `missing zh label: ${s}`);
  }
  assert.ok(text.includes('[ERROR] token=[REDACTED] boom'), 'raw log line kept as is');
  assert.ok(!/Healthy|Bots|Incidents|Acknowledge/.test(text), 'no leftover English UI labels');
  assert.match(el.innerHTML, /var\(--fg/);
  assert.match(el.innerHTML, /var\(--border/);
  assert.match(el.innerHTML, /var\(--warning/);

  // Switch the Dashboard language; the page follows via MutationObserver.
  await act(async () => { document.documentElement.lang = 'en'; await new Promise(r => setTimeout(r, 50)); });
  assert.match(el.textContent, /\[warning\] session stuck in working/);
  assert.match(el.textContent, /Acknowledge/);
  await act(async () => root.unmount());
});

test('dashboard i18n: zh confirmation dialog and refusal reasons are localised', async () => {
  document.documentElement.lang = 'zh-CN';
  const msgs = [];
  window.confirm = m => { msgs.push(m); return false; };
  const inc = { fingerprint: 'x', kind: 'bot_offline', subject: 'botmux-0', severity: 'critical', status: 'open', summary: 'down', evidence: {}, suggestedPlaybook: 'restart_daemon', firstSeenAt: 1, lastSeenAt: 2 };
  const plans = [
    { ok: true, token: 'c'.repeat(32), plan: { steps: ['re-check fleet state', 'botmux restart'], bots: ['botmux-0'], blocking: [], unknown: [] } },
    { ok: false, reason: 'active_turns', plan: { blocking: [{ sessionId: 'r1abcdef00', bot: 'bot-a', why: 'turn_running' }], unknown: [] } },
  ];
  let n = 0;
  const { api } = mockApi({ ...base, 'GET /api/incidents': { ok: true, incidents: [inc] }, 'POST /api/playbooks/restart_daemon/dry-run': () => plans[n++] });
  const { el, root } = await render(api);
  const repair = () => [...el.querySelectorAll('button')].find(b => /修复/.test(b.textContent));
  await act(async () => { repair().click(); await new Promise(r => setTimeout(r, 30)); });
  assert.match(msgs[0], /重启守护进程 预演计划/);
  assert.match(msgs[0], /1\. 重新检查机群状态/);
  assert.match(el.textContent, /已取消/);
  await act(async () => { repair().click(); await new Promise(r => setTimeout(r, 30)); });
  assert.match(el.textContent, /预演被拒绝：有任务正在执行/);
  assert.match(el.textContent, /r1abcdef \(bot-a, 任务执行中\)/);
  document.documentElement.lang = '';
  await act(async () => root.unmount());
});

// ---- market#7 P1-5: background jobs, proxy errors, per-bot problems ----------

const offline = { fingerprint: 'off', kind: 'bot_offline', subject: 'botmux-0', severity: 'critical', status: 'open', summary: 'down', evidence: {}, suggestedPlaybook: 'restart_daemon', firstSeenAt: 1, lastSeenAt: 2 };

test('dashboard [market#7 P1-5]: dry run and apply are polled as jobs; apply is posted once; problems are listed', { timeout: 20_000 }, async () => {
  window.confirm = () => true;
  const planResult = { ok: true, token: 'c'.repeat(32), plan: { steps: ['botmux restart'], bots: ['botmux-0', 'botmux-客服一号'], blocking: [], unknown: [] } };
  const applyResult = { ok: false, reason: 'not_verified_within_timeout', problems: [{ name: 'botmux-客服一号', why: 'not_replaced' }, { name: 'cli_extra', why: 'unmapped_daemon' }] };
  let applyPolls = 0;
  const { api, calls } = mockApi({
    ...base,
    'GET /api/incidents': { ok: true, incidents: [offline] },
    'POST /api/playbooks/restart_daemon/dry-run': { ok: true, job: { id: 'd'.repeat(24), status: 'running' } },
    [`GET /api/jobs/${'d'.repeat(24)}`]: { ok: true, job: { id: 'd'.repeat(24), status: 'done', result: planResult } },
    'POST /api/playbooks/restart_daemon/apply': { ok: true, job: { id: 'e'.repeat(24), status: 'running' } },
    // Still running on the first poll, done on the second.
    [`GET /api/jobs/${'e'.repeat(24)}`]: () => (++applyPolls < 2
      ? { ok: true, job: { id: 'e'.repeat(24), status: 'running' } }
      : { ok: true, job: { id: 'e'.repeat(24), status: 'done', result: applyResult } }),
  });
  const { el, root } = await render(api);
  const repair = [...el.querySelectorAll('button')].find(b => /Repair/.test(b.textContent));
  await act(async () => { repair.click(); await new Promise(r => setTimeout(r, 5_500)); });
  assert.equal(calls.filter(c => c[0] === 'POST' && c[1].endsWith('/apply')).length, 1, 'apply posted exactly once');
  assert.ok(applyPolls >= 2);
  assert.match(el.textContent, /not verified within the timeout/);
  assert.match(el.textContent, /botmux-客服一号 \(process not replaced\)/);
  assert.match(el.textContent, /cli_extra \(daemon not tied to a known bot\)/);
  await act(async () => root.unmount());
});

test('dashboard [market#7 P1-5]: a proxy 504 `error` field is shown, not swallowed', async () => {
  const { api } = mockApi({
    ...base,
    'GET /api/incidents': { ok: true, incidents: [offline] },
    'POST /api/playbooks/restart_daemon/dry-run': { ok: false, error: 'plugin_service_timeout' },
  });
  const { el, root } = await render(api);
  const repair = [...el.querySelectorAll('button')].find(b => /Repair/.test(b.textContent));
  await act(async () => { repair.click(); await new Promise(r => setTimeout(r, 30)); });
  assert.match(el.textContent, /Dry run refused: health service timed out/);
  assert.doesNotMatch(el.textContent, /undefined/);
  await act(async () => root.unmount());
});

test('dashboard [market#7 P1-5]: a running job (e.g. after a reload) disables repair buttons', async () => {
  const { api } = mockApi({
    ...base,
    'GET /api/state': { ...base['GET /api/state'], openIncidents: 1, activeJob: { id: 'e'.repeat(24), kind: 'apply', playbook: 'restart_daemon', startedAt: 1 } },
    'GET /api/incidents': { ok: true, incidents: [offline] },
  });
  const { el, root } = await render(api);
  const repair = [...el.querySelectorAll('button')].find(b => /Repair/.test(b.textContent));
  assert.equal(repair.disabled, true);
  assert.match(el.textContent, /A repair is running \(restart_daemon\)/);
  await act(async () => root.unmount());
});

test('dashboard [review v0.1.2]: a 409 refusal that names another job is shown, not polled as a plan', async () => {
  const { api, calls } = mockApi({
    ...base,
    'GET /api/incidents': { ok: true, incidents: [offline] },
    'POST /api/playbooks/restart_daemon/dry-run': { ok: false, reason: 'apply_in_progress', job: { id: 'f'.repeat(24), status: 'running' } },
  });
  const { el, root } = await render(api);
  const repair = [...el.querySelectorAll('button')].find(b => /Repair/.test(b.textContent));
  await act(async () => { repair.click(); await new Promise(r => setTimeout(r, 30)); });
  assert.match(el.textContent, /Dry run refused: another repair is in progress/);
  assert.ok(!calls.some(c => c[1].startsWith('/api/jobs/')));
  await act(async () => root.unmount());
});

// ---- market#7 re-review of v0.1.2: leaving the page cancels the flow --------

/**
 * Dry run returns a running job; its first poll is held until `release`.
 * Returns the counters and the handle to finish that poll with a valid plan.
 */
function lateDryRun() {
  let release;
  const held = new Promise(r => { release = r; });
  const counts = { confirm: 0, apply: 0, polls: 0 };
  window.confirm = () => { counts.confirm++; return true; };
  const plan = { ok: true, token: 'a'.repeat(32), plan: { steps: ['botmux restart'], bots: ['botmux-0'], blocking: [], unknown: [] } };
  const { api } = mockApi({
    ...base,
    'GET /api/incidents': { ok: true, incidents: [offline] },
    'POST /api/playbooks/restart_daemon/dry-run': { ok: true, job: { id: '1'.repeat(24), status: 'running' } },
    'POST /api/playbooks/restart_daemon/apply': () => { counts.apply++; return { ok: true, job: { id: '2'.repeat(24), status: 'done', result: { ok: true, verified: true, bots: 1 } } }; },
  });
  // The job poll is held open until `release`, like a slow proxy round trip.
  const serviceFetch = api.serviceFetch;
  api.serviceFetch = async (path, init = {}) => {
    const key = `${init.method ?? 'GET'} ${path.split('?')[0]}`;
    if (key === `GET /api/jobs/${'1'.repeat(24)}`) {
      counts.polls++;
      await held;
      return new Response(JSON.stringify({ ok: true, job: { id: '1'.repeat(24), status: 'done', result: plan } }), { status: 200 });
    }
    return serviceFetch(path, init);
  };
  return { api, counts, release };
}

test('dashboard [market#7 v0.1.2 P2]: a dry run that completes after unmount opens no confirmation and posts no apply', { timeout: 20_000 }, async () => {
  const { api, counts, release } = lateDryRun();
  const { el, root } = await render(api);
  const repair = [...el.querySelectorAll('button')].find(b => /Repair/.test(b.textContent));
  // Click, wait until the first poll is in flight (held), then leave the page.
  await act(async () => { repair.click(); await new Promise(r => setTimeout(r, 1_700)); });
  assert.equal(counts.polls, 1, 'the poll is in flight before unmount');
  await act(async () => root.unmount());
  release();
  await new Promise(r => setTimeout(r, 200));
  assert.equal(counts.confirm, 0, 'no confirmation after unmount');
  assert.equal(counts.apply, 0, 'no apply after unmount');
});

test('dashboard [market#7 v0.1.2 P2]: positive control - same sequence without unmount confirms and applies once', { timeout: 20_000 }, async () => {
  const { api, counts, release } = lateDryRun();
  const { el, root } = await render(api);
  const repair = [...el.querySelectorAll('button')].find(b => /Repair/.test(b.textContent));
  await act(async () => { repair.click(); await new Promise(r => setTimeout(r, 1_700)); });
  assert.equal(counts.polls, 1);
  await act(async () => { release(); await new Promise(r => setTimeout(r, 200)); });
  assert.equal(counts.confirm, 1);
  assert.equal(counts.apply, 1);
  assert.match(el.textContent, /applied and verified/);
  await act(async () => root.unmount());
});
