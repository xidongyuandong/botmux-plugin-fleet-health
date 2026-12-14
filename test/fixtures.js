// Replay fixtures derived from real incidents observed on 2026-12-03/04
// (botmux 3.59.17 / 3.59.40). Identifiers are synthetic; timings, pane text
// shapes and states are copied from the recorded evidence.

export const HOUR = 3600_000;
export const NOW = Date.UTC(2026, 11, 4, 3, 44, 0);

export const STATUS_HEALTHY = `supervisor 在线 (pid 16144, 自 2026-12-04T03:47:01.351Z)
  NAME                  PID  STATUS        ↺  EXIT  VERSION  LARK WS
  botmux-0            16165  online        0  -     3.59.40  connected attempts=1 last-inbound=2026-12-04T06:28:09.436Z
  botmux-dashboard    16185  online        0  -     -        —
  botmux-1            16168  online        0  -     3.59.40  connected attempts=1 last-inbound=2026-12-04T06:27:39.653Z
  topic-index         16187  online        0  -     -        —
`;

// Custom-named bot daemons next to numbered ones (botmux-<name> from onboarding,
// review of plugin-market#7). Infrastructure rows carry no appId in fleet-state.
export const STATUS_NAMED = `supervisor 在线 (pid 16144, 自 2026-12-04T03:47:01.351Z)
  NAME                  PID  STATUS        ↺  EXIT  VERSION  LARK WS
  botmux-0            16165  online        0  -     3.59.40  connected attempts=1 last-inbound=2026-12-04T06:28:09.436Z
  botmux-dashboard    16185  online        0  -     -        —
  botmux-claude       16170  online        0  -     3.59.40  connected attempts=1 last-inbound=—
  botmux-Claude-Neon      -  stopped       3  1     -        offline
  botmux-aiden-x.codex 16172 online        0  -     3.59.40  connected attempts=2 last-inbound=—
  topic-index         16187  online        0  -     -        —
`;

export const FLEET_NAMED = {
  'botmux-0': { appId: 'cli_0', restarts: 0, status: 'online', lastExitCode: null },
  'botmux-claude': { appId: 'cli_claude', restarts: 0, status: 'online', lastExitCode: null },
  'botmux-Claude-Neon': { appId: 'cli_neon', restarts: 3, status: 'stopped', lastExitCode: 1 },
  'botmux-aiden-x.codex': { appId: 'cli_aiden', restarts: 0, status: 'online', lastExitCode: null },
  'botmux-dashboard': { appId: null, restarts: 0, status: 'online', lastExitCode: null },
};

export const STATUS_CONNECTING = `supervisor 在线 (pid 16144, 自 2026-12-04T03:47:01.351Z)
  NAME                  PID  STATUS        ↺  EXIT  VERSION  LARK WS
  botmux-0            16165  online        0  -     3.59.40  connecting since 2026-12-04T03:47:07.932Z attempts=1 last-inbound=—
  botmux-1            16168  online        2  1     3.59.40  connected attempts=7 last-inbound=—
`;

export const STATUS_STOPPED = `supervisor 未在运行（下方为上次记录的状态）
  NAME                  PID  STATUS        ↺  EXIT  VERSION  LARK WS
  botmux-0                -  stopped       4  -     -        offline
`;

// Codex pane after a finished turn (recorded on stale session f588aac6).
export const PANE_CODEX_IDLE = `  Task finished; follow-up checks are still pending.
  Worked for 34m 40s • 22:30
› Ask Codex to do anything
  GPT-6.2-Sol xhigh · ~/programs/agents/x · 使用 botmux 发送飞书消息
  ← for agents · ? for shortcuts                                    ⚠ 12 warnings`;

// Claude pane while genuinely working (recorded on 90a39d94): the ❯ composer
// stays visible, only the spinner line proves activity.
export const PANE_CLAUDE_BUSY = `✳ Shenaniganing… (1m 25s · ↓ 1.4k tokens · thought for 1s)
Fanyi ● On · ⚙
────────────────────────────────────────
❯
────────────────────────────────────────
  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents`;

export const PANE_CLAUDE_IDLE = `  ⎿  Tip: Hit shift+tab to cycle between manual mode
Fanyi ● On · ⚙
────────────────────────────────────────
❯
────────────────────────────────────────
  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents`;

function session(id, over = {}) {
  return {
    sessionId: `${id}-0000-4000-8000-000000000000`, larkAppId: 'cli_app_a', botName: 'bot-a', cli: 'codex',
    backendType: 'tmux', tmuxSession: `bmx-${id}`, liveness: 'alive', turn: 'idle', queued: false, closed: false,
    lastActivityAt: NOW - 60_000, rawStatus: 'idle', ...over,
  };
}

/** The 2026-12-04 picture: 6 stale "working" codex sessions + 3 real turns. */
export function observeIncident20261204() {
  const stale = [
    ['f588aac6', 61.2], ['36aaffec', 63.9], ['a15d9aac', 45.5],
    ['fb43bc1e', 89.4], ['46b37520', 48.4], ['56124708', 45.9],
  ].map(([id, h]) => session(id, { turn: 'working', lastActivityAt: NOW - h * HOUR }));
  const real = [
    session('90a39d94', { cli: 'claude-code', turn: 'working', lastActivityAt: NOW - 1.6 * 60_000 }),
    session('648a395f', { turn: 'working', lastActivityAt: NOW - 1.6 * 60_000 }),
    session('1f15fdf3', { turn: 'working', lastActivityAt: NOW - 5 * 60_000 }),
  ];
  const idle = [session('7ee45698', { cli: 'claude-code' }), session('dormant1', { liveness: 'not_running', turn: 'unknown' })];
  return {
    ok: true,
    observedAt: NOW,
    daemons: [
      { larkAppId: 'cli_app_a', probeOk: true, sessions: [...stale, ...real, ...idle] },
      { larkAppId: 'cli_app_b', probeOk: true, sessions: [] },
    ],
  };
}

export const STALE_IDS = ['f588aac6', '36aaffec', 'a15d9aac', 'fb43bc1e', '46b37520', '56124708'];

export function panesForStale() {
  return Object.fromEntries(STALE_IDS.map(id => [`bmx-${id}`, { text: PANE_CODEX_IDLE, backgroundJobs: 0 }]));
}
