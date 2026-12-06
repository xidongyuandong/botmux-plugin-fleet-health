// Incident detectors. Pure: (snapshot, previous, options) -> incidents.
// Missing evidence produces `unknown`-grade incidents, never "healthy".

export const DEFAULTS = Object.freeze({
  staleWorkingMs: 2 * 3600_000,
  staleConfirmMs: 60_000,
  collectFailThreshold: 2,
  queueBlockedMs: 30 * 60_000,
  connectingGraceMs: 3 * 60_000,
  reconnectStormDelta: 5,
  errorBurstThreshold: 5,
});

// Spinner / progress markers of a running turn. Claude cycles several glyphs
// and keeps its `❯` composer visible while working, so these must win.
const BUSY_PANE = /esc to interrupt|\(\d+[hms][^)]*·|•\s*Working\b|^[✳✻✶✢✽✺*·]\s*\S+…/m;
// The CLI's own idle footer, not a bare prompt character.
const IDLE_MARKERS = {
  codex: /^\s*›\s+Ask Codex\b/m,
  'claude-code': /^❯\s*$[\s\S]*(?:⏵⏵|for shortcuts|for agents)/m,
};

/**
 * Classify the visible tail of a tmux pane for a known CLI. `idle` needs the
 * CLI's idle footer and no busy marker; anything else is `busy` or `unknown`.
 * @param {string|null|undefined} text
 * @param {string|null|undefined} cli
 * @returns {'idle'|'busy'|'unknown'}
 */
export function classifyPane(text, cli = 'codex') {
  if (typeof text !== 'string' || !text.trim()) return 'unknown';
  const tail = text.split('\n').filter(l => l.trim()).slice(-12).join('\n');
  if (BUSY_PANE.test(tail)) return 'busy';
  const idle = IDLE_MARKERS[cli];
  if (idle && idle.test(tail)) return 'idle';
  return 'unknown';
}

/** Kinds derived from `botmux status` / `observe`; frozen while that source is unavailable. */
const STATUS_KINDS = ['bot_offline', 'crash_loop', 'ws_reconnect_storm', 'version_drift'];
const OBSERVE_KINDS = ['stale_working', 'queue_blocked'];

function incident(kind, subject, severity, summary, evidence, suggestedPlaybook = null, sticky = false) {
  return { fingerprint: `${kind}:${subject}`, kind, subject, severity, summary, evidence, suggestedPlaybook, sticky };
}

/** One-shot (log-derived) incidents stay open this long unless re-seen or acknowledged. */
export const STICKY_TTL_MS = 24 * 3600_000;

/**
 * @param {object} snap  { now, statusOk, statusRows, fleet, observe, panes, logFaults, binaryVersion }
 * @param {object} prev  { botSince: {name:{state,since,attempts,restarts}} }
 * @param {object} [opts]
 * @returns {{ incidents: object[], next: object }}
 */
export function detect(snap, prev = {}, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const now = snap.now;
  const incidents = [];
  const botSince = snap.statusOk ? {} : { ...(prev.botSince ?? {}) };
  const staleSeen = {};
  const frozenKinds = [...(snap.statusOk ? [] : STATUS_KINDS), ...(snap.observe?.ok ? [] : OBSERVE_KINDS)];

  // A single failed collection is usually a slow or interrupted call (host
  // sleep, load spike); only consecutive failures are a transport incident.
  // The restart guard is unaffected: it refuses on any unknown state.
  const statusFailStreak = snap.statusOk ? 0 : (prev.statusFailStreak ?? 0) + 1;
  const observeFailStreak = snap.observe?.ok ? 0 : (prev.observeFailStreak ?? 0) + 1;
  if (statusFailStreak >= o.collectFailThreshold) {
    incidents.push(incident('transport_down', 'fleet', 'critical', `\`botmux status\` failed ${statusFailStreak} checks in a row; daemon state unknown`, { error: snap.statusError ?? null, consecutive: statusFailStreak }));
  }
  if (observeFailStreak >= o.collectFailThreshold) {
    incidents.push(incident('observe_unavailable', 'fleet', 'warning', `observe unavailable for ${observeFailStreak} checks: ${snap.observe?.reason ?? 'unknown'}`, { consecutive: observeFailStreak }));
  }
  if ((statusFailStreak > 0 && statusFailStreak < o.collectFailThreshold) || (observeFailStreak > 0 && observeFailStreak < o.collectFailThreshold)) {
    incidents.push(incident('monitor_degraded', 'collection', 'info', 'one health check could not read botmux status/observe; waiting for the next check before alerting',
      { statusFailed: statusFailStreak > 0, observeFailed: observeFailStreak > 0, error: snap.statusError ?? snap.observe?.reason ?? null }));
  }

  for (const row of snap.statusRows ?? []) {
    const before = prev.botSince?.[row.name];
    const wsState = row.status === 'online' ? row.ws.state : row.status;
    const since = before && before.state === wsState ? before.since : now;
    botSince[row.name] = { state: wsState, since, attempts: row.ws.attempts, restarts: row.restarts };

    if (row.status !== 'online') {
      incidents.push(incident('bot_offline', row.name, 'critical', `${row.name} is ${row.status}`, { row }, 'restart_daemon'));
    } else if (row.ws.state !== 'connected' && now - since >= o.connectingGraceMs) {
      incidents.push(incident('bot_offline', row.name, 'critical', `${row.name} Feishu connection ${row.ws.state} for ${Math.round((now - since) / 60_000)} min`, { row, since }));
    }
    if (before && row.ws.attempts != null && before.attempts != null && row.ws.attempts - before.attempts >= o.reconnectStormDelta) {
      incidents.push(incident('ws_reconnect_storm', row.name, 'warning', `${row.name} reconnect attempts +${row.ws.attempts - before.attempts} in one cycle`, { from: before.attempts, to: row.ws.attempts }));
    }
    if (before && row.restarts > before.restarts) {
      incidents.push(incident('crash_loop', row.name, 'critical', `${row.name} restarted ${row.restarts - before.restarts} time(s) since last check`, { from: before.restarts, to: row.restarts, lastExit: row.lastExit }));
    }
    if (snap.binaryVersion && row.version && row.version !== snap.binaryVersion) {
      incidents.push(incident('version_drift', row.name, 'info', `${row.name} runs ${row.version}, installed binary is ${snap.binaryVersion}`, { running: row.version, installed: snap.binaryVersion }, 'restart_daemon'));
    }
  }

  for (const d of snap.observe?.daemons ?? []) {
    for (const s of d.sessions) {
      if (s.closed || s.liveness !== 'alive' || s.lastActivityAt == null) continue;
      const idleMs = now - s.lastActivityAt;
      const short = String(s.sessionId).slice(0, 8);
      if (s.turn === 'working' && idleMs >= o.staleWorkingMs) {
        const pane = snap.panes?.[s.tmuxSession] ?? null;
        const paneState = classifyPane(pane?.text, s.cli);
        const quiet = paneState === 'idle' && pane?.backgroundJobs === 0;
        const seen = prev.staleSeen?.[s.sessionId];
        const sameQuiet = quiet && seen?.lastActivityAt === s.lastActivityAt;
        if (quiet) staleSeen[s.sessionId] = { lastActivityAt: s.lastActivityAt, firstQuietAt: sameQuiet ? seen.firstQuietAt : now };
        // Confirmed only when the same quiet state (same lastActivityAt, idle
        // pane, no jobs) has held for staleConfirmMs across checks: two
        // snapshots seconds apart (dry-run then apply) are not enough.
        const confirmed = sameQuiet && now - seen.firstQuietAt >= o.staleConfirmMs;
        incidents.push(incident(
          'stale_working', short, confirmed ? 'warning' : 'info',
          `${short} (${s.botName ?? s.larkAppId}) shows working with no activity for ${(idleMs / 3600_000).toFixed(1)}h; pane ${paneState}`,
          { sessionId: s.sessionId, larkAppId: s.larkAppId, cli: s.cli, idleHours: +(idleMs / 3600_000).toFixed(1), paneState, backgroundJobs: pane?.backgroundJobs ?? null, confirmed, awaitingSecondCheck: quiet && !confirmed },
          confirmed ? 'restart_daemon' : null,
        ));
      }
      if (s.queued && idleMs >= o.queueBlockedMs) {
        incidents.push(incident('queue_blocked', short, 'warning', `${short} has queued input but no activity for ${Math.round(idleMs / 60_000)} min`, { sessionId: s.sessionId, larkAppId: s.larkAppId }));
      }
    }
  }

  for (const f of snap.logFaults ?? []) {
    if (f.kind === 'error' && f.count >= o.errorBurstThreshold) {
      incidents.push(incident('log_error_burst', `${f.file}:${f.ino ?? 0}:${f.offsetStart}`, 'warning', `${f.count} ERROR/FATAL lines in ${f.file}`, f, null, true));
    } else if (f.kind === 'submit_unconfirmed') {
      incidents.push(incident('submit_unconfirmed', `${f.file}:${f.ino ?? 0}:${f.offsetStart}`, 'info',
        `submit not confirmed in ${f.file}; verify in the session transcript before resending`, f, null, true));
    }
  }

  return { incidents, next: { botSince, staleSeen, statusFailStreak, observeFailStreak }, frozenKinds };
}

/**
 * Merge freshly detected incidents into the stored set: keep firstSeenAt,
 * resolve incidents that are no longer detected. Returns new objects only.
 */
export function reconcile(stored, detected, now, { frozenKinds = [] } = {}) {
  const byFp = new Map(stored.map(i => [i.fingerprint, i]));
  const seen = new Set();
  const out = [];
  for (const d of detected) {
    seen.add(d.fingerprint);
    const old = byFp.get(d.fingerprint);
    const reopened = old && old.status === 'resolved';
    out.push({
      ...d,
      status: old && !reopened && old.status === 'acknowledged' ? 'acknowledged' : 'open',
      firstSeenAt: old && !reopened ? old.firstSeenAt : now,
      lastSeenAt: now,
      isNew: !old || reopened,
    });
  }
  for (const old of stored) {
    if (seen.has(old.fingerprint)) continue;
    const keep = old.status !== 'resolved'
      && ((old.sticky && now - old.lastSeenAt < STICKY_TTL_MS) || frozenKinds.includes(old.kind));
    if (old.status === 'resolved' || keep) out.push({ ...old, isNew: false });
    else out.push({ ...old, status: 'resolved', resolvedAt: now, isNew: false });
  }
  return out;
}
