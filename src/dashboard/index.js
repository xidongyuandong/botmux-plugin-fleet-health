// Health Monitor dashboard page. Uses the host React instance and talks to the
// plugin service only through api.serviceFetch (admin-authenticated proxy).
// Language follows the Dashboard (<html lang>), colours follow its theme
// tokens. Raw log lines, evidence and audit entries keep their original text.

const REFRESH_MS = 10_000;
// Repair jobs run in the service; the page polls them. The deadline covers the
// longest apply (120 s restart + 180 s verification + re-checks) with margin.
const JOB_POLL_MS = 1_500;
const JOB_DEADLINE_MS = 8 * 60_000;
const JOB_MAX_POLL_FAILURES = 10;

const T = {
  zh: {
    loading: '加载中…',
    unavailable: '健康服务不可用：{0}',
    healthy: '● 运行正常',
    openIncidents: '● {0} 个未处理事件',
    version: 'botmux {0}',
    lastCheck: '上次检查 {0}（每 {1} 秒）',
    sessions: '会话：{0}',
    checkNow: '立即检查',
    checking: '检查中…',
    refreshFailed: '刷新失败：{0}',
    degradedFailed: '监控异常：最近检查失败（{0} 次）：{1}。下方数据可能已过期。',
    degradedStale: '监控异常：最近 3 个周期没有成功检查。下方数据可能已过期。',
    bots: '机器人',
    colDaemon: '进程', colStatus: '状态', colFeishu: '飞书连接', colRestarts: '重启次数', colVersion: '版本', colInbound: '最近收到消息',
    attempts: '（尝试 {0} 次）',
    incidents: '事件',
    noIncidents: '没有未处理的事件。',
    acknowledged: '（已确认）',
    seen: '首次发现 {0} · 最近发现 {1}',
    evidence: '证据（原文）',
    acknowledge: '确认',
    repair: '修复：{0}（先预演）',
    working: '执行中…',
    liveLog: '实时守护进程日志（已脱敏，仅新增行，保留原文）',
    noLog: '服务启动后暂无新日志。',
    audit: '审计日志（原文）',
    empty: '暂无。',
    cancelled: '已取消。',
    refused: '预演被拒绝：{0}',
    stateUnknown: '状态无法确认：',
    blocking: '会阻断的会话：',
    confirm: '{0} 预演计划：\n\n{1}\n\n涉及机器人：{2}\n当前没有正在执行的真实任务。确认执行？',
    applied: '{0} 已执行并验证（{1} 个机器人在线且已连接）。',
    notCompleted: '{0} 未完成：{1}',
    problems: '未通过验证的机器人：',
    jobRunning: '修复正在执行（{0}），完成前不能再次发起。',
    sessionCount: { idle: '空闲', working: '执行中', not_running: '未运行', closed: '已关闭', unknown: '未知' },
    botStatus: { online: '在线', stopped: '已停止', errored: '异常', offline: '离线' },
    ws: { connected: '已连接', connecting: '连接中', offline: '离线', disconnected: '已断开', unknown: '未知' },
    severity: { critical: '严重', warning: '警告', info: '提示' },
    playbook: { restart_daemon: '重启守护进程' },
    step: {
      're-check fleet state': '重新检查机群状态',
      'botmux restart': '执行 botmux restart',
      'poll until every bot runs a new process and is online + connected': '轮询直到所有机器人换成新进程、在线且已连接',
      'record result': '记录结果',
    },
    reason: {
      state_unknown: '机群状态无法确认', active_turns: '有任务正在执行', invalid_or_expired_token: '确认已过期，请重新预演',
      apply_in_progress: '已有修复在执行', command_failed: '重启命令失败', not_verified_within_timeout: '规定时间内未验证成功',
      unknown_playbook: '未知修复项', token_required: '缺少确认凭据',
      plugin_service_timeout: '健康服务响应超时', job_poll_failed: '无法读取修复任务状态，请查看审计日志', job_still_running: '修复仍在执行，请稍后查看审计日志', job_not_found: '找不到修复任务（服务可能已重启），请查看审计日志',
      unauthorized: '未授权', internal_error: '服务内部错误',
    },
    why: {
      queued_input: '有排队消息', liveness_not_proven: '进程状态未确认', turn_running: '任务执行中', turn_state_unknown: '任务状态未知',
      missing: '重启后未出现', not_replaced: '进程未更换', not_online: '不在线', not_connected: '飞书未连接', unmapped_daemon: '无法对应到已知机器人的守护进程',
    },
    kind: {
      transport_down: '无法获取守护进程状态', observe_unavailable: '会话观测不可用', bot_offline: '机器人离线',
      ws_reconnect_storm: '频繁重连', crash_loop: '反复崩溃重启', version_drift: '版本不一致', stale_working: '会话卡在执行中',
      queue_blocked: '排队消息未处理', log_error_burst: '日志错误激增', submit_unconfirmed: '消息提交未确认', monitor_degraded: '监控自身异常',
    },
  },
  en: {
    loading: 'Loading…',
    unavailable: 'Health service unavailable: {0}',
    healthy: '● Healthy',
    openIncidents: '● {0} open incident(s)',
    version: 'botmux {0}',
    lastCheck: 'last check {0} (every {1}s)',
    sessions: 'sessions: {0}',
    checkNow: 'Check now',
    checking: 'Checking…',
    refreshFailed: 'refresh failed: {0}',
    degradedFailed: 'Monitor degraded: last check failed ({0}×): {1}. Data below may be outdated.',
    degradedStale: 'Monitor degraded: no successful check in the last 3 intervals. Data below may be outdated.',
    bots: 'Bots',
    colDaemon: 'Daemon', colStatus: 'Status', colFeishu: 'Feishu', colRestarts: 'Restarts', colVersion: 'Version', colInbound: 'Last inbound',
    attempts: ' (attempts {0})',
    incidents: 'Incidents',
    noIncidents: 'No open incidents.',
    acknowledged: ' (acknowledged)',
    seen: 'first seen {0} · last seen {1}',
    evidence: 'Evidence (raw)',
    acknowledge: 'Acknowledge',
    repair: 'Repair: {0} (dry run first)',
    working: 'Working…',
    liveLog: 'Live daemon log (redacted, new lines only, original text)',
    noLog: 'No new log lines since the service started.',
    audit: 'Audit log (raw)',
    empty: 'Empty.',
    cancelled: 'Cancelled.',
    refused: 'Dry run refused: {0}',
    stateUnknown: 'State not trusted:',
    blocking: 'Blocking sessions:',
    confirm: 'Dry run for {0}:\n\n{1}\n\nBots: {2}\nNo real turn is running right now. Apply?',
    applied: '{0} applied and verified ({1} bots online and connected).',
    notCompleted: '{0} not completed: {1}',
    problems: 'Bots that failed verification:',
    jobRunning: 'A repair is running ({0}); wait for it to finish.',
    sessionCount: { idle: 'idle', working: 'working', not_running: 'not running', closed: 'closed', unknown: 'unknown' },
    botStatus: { online: 'online', stopped: 'stopped', errored: 'errored', offline: 'offline' },
    ws: { connected: 'connected', connecting: 'connecting', offline: 'offline', disconnected: 'disconnected', unknown: 'unknown' },
    severity: { critical: 'critical', warning: 'warning', info: 'info' },
    playbook: { restart_daemon: 'restart_daemon' },
    reason: {
      state_unknown: 'fleet state unknown', active_turns: 'turns are running', invalid_or_expired_token: 'confirmation expired, run the dry run again',
      apply_in_progress: 'another repair is in progress', command_failed: 'restart command failed', not_verified_within_timeout: 'not verified within the timeout',
      unknown_playbook: 'unknown repair', token_required: 'confirmation token missing',
      plugin_service_timeout: 'health service timed out', job_poll_failed: 'could not read the repair job; check the audit log', job_still_running: 'the repair is still running; check the audit log later', job_not_found: 'repair job not found (the service may have restarted); check the audit log',
      unauthorized: 'unauthorized', internal_error: 'internal service error',
    },
    why: {
      queued_input: 'queued input', liveness_not_proven: 'liveness not proven', turn_running: 'turn running', turn_state_unknown: 'turn state unknown',
      missing: 'missing after restart', not_replaced: 'process not replaced', not_online: 'not online', not_connected: 'Feishu not connected', unmapped_daemon: 'daemon not tied to a known bot',
    },
    kind: {
      transport_down: 'daemon status unavailable', observe_unavailable: 'session observation unavailable', bot_offline: 'bot offline',
      ws_reconnect_storm: 'reconnect storm', crash_loop: 'crash loop', version_drift: 'version drift', stale_working: 'session stuck in working',
      queue_blocked: 'queued input not processed', log_error_burst: 'log error burst', submit_unconfirmed: 'submit unconfirmed', monitor_degraded: 'monitor degraded',
    },
  },
};

/** Dashboard language: zh when <html lang> starts with zh, otherwise en. */
export function hostLocale(doc = typeof document === 'undefined' ? null : document) {
  return /^zh\b/i.test(doc?.documentElement?.lang ?? '') ? 'zh' : 'en';
}

function fmt(template, ...args) {
  return String(template).replace(/\{(\d+)\}/g, (_, n) => String(args[Number(n)] ?? ''));
}

/** Localised one-line summary built from structured evidence; falls back to the service text. */
export function incidentSummary(i, loc) {
  const zh = loc === 'zh';
  const e = i.evidence ?? {};
  const short = id => String(id ?? '').slice(0, 8);
  switch (i.kind) {
    case 'stale_working':
      return zh
        ? `${short(e.sessionId)} 显示执行中，但已 ${e.idleHours} 小时无活动；终端${e.paneState === 'idle' ? '空闲' : e.paneState === 'busy' ? '忙碌' : '状态未知'}${e.confirmed ? '（已确认卡住）' : e.awaitingSecondCheck ? '（待下次检查确认）' : ''}`
        : i.summary;
    case 'version_drift':
      return zh ? `${i.subject} 运行 ${e.running}，已安装版本为 ${e.installed}` : i.summary;
    case 'crash_loop':
      return zh ? `${i.subject} 自上次检查以来重启 ${e.to - e.from} 次` : i.summary;
    case 'ws_reconnect_storm':
      return zh ? `${i.subject} 一个周期内重连 ${e.to - e.from} 次` : i.summary;
    case 'bot_offline':
      return zh ? `${i.subject} 离线或飞书未连接` : i.summary;
    case 'submit_unconfirmed':
      return zh ? `${e.file ?? ''} 中有消息未确认送达；重发前请先在会话记录中核对` : i.summary;
    case 'log_error_burst':
      return zh ? `${e.file ?? ''} 出现 ${e.count} 条 ERROR/FATAL 日志` : i.summary;
    case 'queue_blocked':
      return zh ? `${short(e.sessionId)} 有排队消息但长时间无进展` : i.summary;
    default:
      return i.summary;
  }
}

const sev = { critical: 'var(--danger, #d83a48)', warning: 'var(--warning, #c27c0e)', info: 'var(--muted, #566078)' };

export default function PluginDashboard({ api }) {
  const React = api.react;
  const h = React.createElement;
  const { useCallback, useEffect, useRef, useState } = React;
  // Polling stops on unmount, so a late dry-run result never opens a confirm.
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const [loc, setLoc] = useState(() => hostLocale());
  const [state, setState] = useState(null);
  const [incidents, setIncidents] = useState([]);
  const [logs, setLogs] = useState([]);
  const [audit, setAudit] = useState([]);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(null);
  const [notice, setNotice] = useState(null);
  const t = T[loc];
  const time = v => (v ? new Date(v).toLocaleString(loc === 'zh' ? 'zh-CN' : 'en') : '—');
  const label = (table, key) => t[table]?.[key] ?? key;

  // Follow the Dashboard's language switch without a reload.
  useEffect(() => {
    if (typeof document === 'undefined') return undefined;
    const MutationObserver = document.defaultView?.MutationObserver;
    if (typeof MutationObserver !== 'function') {
      const timer = setInterval(() => setLoc(hostLocale()), 2_000);
      return () => clearInterval(timer);
    }
    const obs = new MutationObserver(() => setLoc(hostLocale()));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
    return () => obs.disconnect();
  }, []);

  const getJson = useCallback(async (path, init) => {
    const res = await api.serviceFetch(path, init);
    const body = await res.json().catch(() => ({ ok: false, reason: `http_${res.status}` }));
    if (!res.ok && body.ok !== false) return { ok: false, reason: `http_${res.status}` };
    // The host proxy reports its own failures as `error` (e.g. 504
    // plugin_service_timeout); the service uses `reason`.
    if (body.ok === false && body.reason == null) return { ...body, reason: body.error ?? `http_${res.status}` };
    return body;
  }, [api]);

  const post = (path, body) => getJson(path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}),
  });

  /**
   * POST a repair step and wait for its background job. A failed poll (proxy
   * hiccup) is retried; the request itself is never re-sent, so an apply runs
   * at most once.
   */
  async function runJob(path, body) {
    const started = await post(path, body);
    // A refusal (e.g. 409 apply_in_progress) may name another job; never poll it as ours.
    if (started.ok === false || !started.job) return started;
    const deadline = Date.now() + JOB_DEADLINE_MS;
    let job = started.job;
    let failures = 0;
    while (job.status !== 'done') {
      if (!mounted.current) return { ok: false, reason: 'cancelled' };
      if (Date.now() > deadline) return { ok: false, reason: 'job_still_running' };
      await new Promise(r => setTimeout(r, JOB_POLL_MS));
      const polled = await getJson(`/api/jobs/${job.id}`).catch(() => null);
      if (polled?.ok) { job = polled.job; failures = 0; continue; }
      if (polled?.reason === 'job_not_found' || polled?.reason === 'unauthorized') return { ok: false, reason: polled.reason };
      // Transient proxy errors are retried, a persistent failure is reported.
      if (++failures >= JOB_MAX_POLL_FAILURES) return { ok: false, reason: polled?.reason ?? 'job_poll_failed' };
    }
    // The last poll may resolve after the page was left; a late result must
    // never reach the confirmation or the apply.
    if (!mounted.current) return { ok: false, reason: 'cancelled' };
    return job.result ?? { ok: false, reason: 'internal_error' };
  }

  const refresh = useCallback(async () => {
    try {
      const [s, i, l, a] = await Promise.all([
        getJson('/api/state'), getJson('/api/incidents'), getJson('/api/logs?n=150'), getJson('/api/audit'),
      ]);
      if (!s.ok) throw new Error(s.reason ?? 'service unavailable');
      setState(s); setIncidents(i.incidents ?? []); setLogs(l.lines ?? []); setAudit(a.entries ?? []);
      setError(null);
    } catch (err) {
      setError(String(err?.message ?? err));
    }
  }, [getJson]);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, REFRESH_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  async function checkNow() {
    setBusy('check');
    await post('/api/check');
    await refresh();
    setBusy(null);
  }

  async function ack(fp) {
    await post(`/api/incidents/${encodeURIComponent(fp)}/ack`);
    refresh();
  }

  async function runPlaybook(id) {
    setBusy(id);
    setNotice(null);
    const name = label('playbook', id);
    try {
      const plan = await runJob(`/api/playbooks/${id}/dry-run`);
      // Left the page while the dry run ran: no confirmation, no apply.
      if (!mounted.current || plan.reason === 'cancelled') return;
      if (!plan.ok || !plan.plan) {
        const blocking = plan.plan?.blocking?.map(b => `${String(b.sessionId).slice(0, 8)} (${b.bot}, ${label('why', b.why)})`).join('\n') ?? '';
        const unknown = [...(plan.plan?.unknown ?? []), ...(plan.detail ?? [])].join('\n');
        setNotice({ kind: 'warn', text: [
          fmt(t.refused, label('reason', plan.reason)),
          unknown && `${t.stateUnknown}\n${unknown}`,
          blocking && `${t.blocking}\n${blocking}`,
        ].filter(Boolean).join('\n') });
        return;
      }
      const steps = plan.plan.steps.map((s, n) => `${n + 1}. ${t.step?.[s] ?? s}`).join('\n');
      const ok = window.confirm(fmt(t.confirm, name, steps, plan.plan.bots.join(', ')));
      if (!mounted.current) return;
      if (!ok) { setNotice({ kind: 'info', text: t.cancelled }); return; }
      const result = await runJob(`/api/playbooks/${id}/apply`, { token: plan.token });
      // An apply already started keeps running in the service (audit log); the
      // closed page only stops following it.
      if (!mounted.current) return;
      const problems = (result.problems ?? []).map(p => `${p.name} (${label('why', p.why)})`).join('\n');
      setNotice(result.ok
        ? { kind: 'ok', text: fmt(t.applied, name, result.bots) }
        : { kind: 'warn', text: [fmt(t.notCompleted, name, label('reason', result.reason)), problems && `${t.problems}\n${problems}`].filter(Boolean).join('\n') });
    } finally {
      if (mounted.current) {
        setBusy(null);
        refresh();
      }
    }
  }

  const box = { border: '1px solid var(--border, rgba(128,128,128,.3))', borderRadius: 'var(--radius-md, 8px)', background: 'var(--surface, transparent)', color: 'var(--fg, inherit)', padding: 12, marginBottom: 12 };
  const btn = { padding: '4px 10px', borderRadius: 'var(--radius-sm, 6px)', border: '1px solid var(--border, rgba(128,128,128,.5))', background: 'var(--surface-raised, transparent)', color: 'var(--fg, inherit)', cursor: 'pointer', marginRight: 6, font: 'inherit' };
  const td = { padding: '4px 8px', borderBottom: '1px solid var(--border-soft, rgba(128,128,128,.15))', textAlign: 'left', verticalAlign: 'top' };
  const heading = { marginTop: 0, fontSize: 'var(--fs-14, 14px)', fontWeight: 600 };
  const mono = { fontFamily: 'var(--font-mono, ui-monospace, monospace)', fontSize: 'var(--fs-12, 12px)' };
  const muted = { color: 'var(--muted, #566078)' };

  if (!state) return h('div', { style: { padding: 16, color: 'var(--fg, inherit)' } }, error ? fmt(t.unavailable, error) : t.loading);

  const healthy = state.statusOk && state.observeOk && state.openIncidents === 0 && !state.checkError && !state.dataStale;
  const counts = Object.entries(state.sessionCounts ?? {}).map(([k, v]) => `${label('sessionCount', k)} ${v}`).join(' · ');

  return h('div', { style: { padding: 16, fontSize: 'var(--fs-13, 13px)', lineHeight: 1.5, color: 'var(--fg, inherit)' } },
    h('div', { style: { ...box, display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' } },
      h('strong', { style: { fontSize: 16, color: healthy ? 'var(--success, #1a7f37)' : sev.warning } }, healthy ? t.healthy : fmt(t.openIncidents, state.openIncidents)),
      h('span', null, fmt(t.version, state.binaryVersion ?? '?')),
      h('span', { style: muted }, fmt(t.lastCheck, state.lastCheckAt ? new Date(state.lastCheckAt).toLocaleTimeString(loc === 'zh' ? 'zh-CN' : 'en') : '—', state.intervalSec)),
      h('span', { style: muted }, fmt(t.sessions, counts || '—')),
      h('button', { style: btn, disabled: busy === 'check', onClick: checkNow }, busy === 'check' ? t.checking : t.checkNow),
      error && h('span', { style: { color: sev.critical } }, fmt(t.refreshFailed, error)),
    ),
    (state.checkError || state.dataStale) && h('div', { style: { ...box, color: sev.critical, background: 'var(--danger-soft, transparent)' } },
      state.checkError ? fmt(t.degradedFailed, state.consecutiveFailures, state.checkError) : t.degradedStale),
    state.activeJob && !busy && h('div', { style: { ...box, color: sev.warning } }, fmt(t.jobRunning, label('playbook', state.activeJob.playbook))),
    notice && h('pre', { style: { ...box, whiteSpace: 'pre-wrap', fontFamily: 'inherit', color: notice.kind === 'ok' ? 'var(--success, #1a7f37)' : notice.kind === 'warn' ? sev.warning : 'var(--fg, inherit)' } }, notice.text),

    h('div', { style: box },
      h('h3', { style: heading }, t.bots),
      h('table', { style: { borderCollapse: 'collapse', width: '100%' } },
        h('thead', null, h('tr', { style: muted }, [t.colDaemon, t.colStatus, t.colFeishu, t.colRestarts, t.colVersion, t.colInbound].map(c => h('th', { key: c, style: { ...td, fontWeight: 500 } }, c)))),
        h('tbody', null, state.bots.map(b => h('tr', { key: b.name },
          h('td', { style: td }, b.name),
          h('td', { style: td }, label('botStatus', b.status)),
          h('td', { style: { ...td, color: b.ws.state === 'connected' ? 'inherit' : sev.critical } }, `${label('ws', b.ws.state)}${b.ws.attempts != null ? fmt(t.attempts, b.ws.attempts) : ''}`),
          h('td', { style: td }, b.restarts),
          h('td', { style: td }, b.version ?? '—'),
          h('td', { style: td }, time(b.ws.lastInbound)),
        ))),
      ),
    ),

    h('div', { style: box },
      h('h3', { style: heading }, t.incidents),
      incidents.length === 0 ? h('div', { style: muted }, t.noIncidents) : incidents.map(i => h('div', { key: i.fingerprint, style: { borderLeft: `3px solid ${sev[i.severity]}`, paddingLeft: 10, marginBottom: 10 } },
        h('div', null,
          h('strong', { style: { color: sev[i.severity] } }, `[${label('severity', i.severity)}] ${label('kind', i.kind)}`), ` ${incidentSummary(i, loc)}`,
          i.status === 'acknowledged' && h('em', { style: muted }, t.acknowledged),
        ),
        h('div', { style: muted }, fmt(t.seen, time(i.firstSeenAt), time(i.lastSeenAt))),
        h('details', null, h('summary', { style: { cursor: 'pointer' } }, t.evidence), h('pre', { style: { ...mono, whiteSpace: 'pre-wrap', margin: 0 } }, JSON.stringify(i.evidence, null, 2))),
        h('div', { style: { marginTop: 4 } },
          i.status !== 'acknowledged' && h('button', { style: btn, onClick: () => ack(i.fingerprint) }, t.acknowledge),
          i.suggestedPlaybook && h('button', { style: btn, disabled: !!busy || !!state.activeJob, onClick: () => runPlaybook(i.suggestedPlaybook) },
            busy === i.suggestedPlaybook ? t.working : fmt(t.repair, label('playbook', i.suggestedPlaybook))),
        ),
      )),
    ),

    h('div', { style: box },
      h('h3', { style: heading }, t.liveLog),
      h('pre', { style: { ...mono, maxHeight: 320, overflow: 'auto', margin: 0, whiteSpace: 'pre-wrap' } },
        logs.length ? logs.map((l, n) => h('div', { key: n, style: { color: l.level === 'error' ? sev.critical : l.level === 'warn' ? sev.warning : 'inherit' } }, `${l.file}  ${l.text}`)) : t.noLog),
    ),

    h('div', { style: box },
      h('h3', { style: heading }, t.audit),
      h('pre', { style: { ...mono, maxHeight: 200, overflow: 'auto', margin: 0, whiteSpace: 'pre-wrap' } },
        audit.length ? audit.slice().reverse().map((e, n) => h('div', { key: n }, `${e.at}  ${JSON.stringify({ ...e, at: undefined })}`)) : t.empty),
    ),
  );
}
