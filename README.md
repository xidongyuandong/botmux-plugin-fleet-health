# botmux-plugin-fleet-health

A Botmux plugin that watches a local Botmux fleet, records evidence-backed
incidents, shows them on a Dashboard page, and offers repairs that only run
after a dry run and an explicit confirmation.

- **Status:** derived project (not official Botmux). Scaffolded with
  `botmux plugin init` (Botmux 3.59.40), then rewritten. Version 0.1.3.
- **Package:** `botmux-plugin-fleet-health`, plugin id `fleet-health`. Not published to npm.
- **Tested against:** Botmux 3.59.40 on macOS (tmux backend).

## Why

On 2026-12-03/04 six Codex sessions kept the status `working` for 45–89 hours
after their turns had finished. Nothing reported it, and it blocked every safe
daemon restart until the tmux panes were inspected by hand. The built-in
Dashboard "监控" page only shows CPU/memory, and the only health check was an
ad-hoc scheduled job inside one Claude session. This plugin makes that check a
persistent part of Botmux.

## What it does

| Part | Behaviour |
| --- | --- |
| Host Service (`mode: auto`, `127.0.0.1:9360` only) | Every 60 s: `botmux status`, `botmux observe --active`, `fleet-state.json`, new daemon-log lines (byte cursors, first run is a baseline), tmux pane + process tree only for stale-working candidates |
| Detectors | `transport_down`, `observe_unavailable`, `bot_offline` (incl. Feishu not connected after a 3 min grace), `ws_reconnect_storm`, `crash_loop`, `version_drift`, `stale_working`, `queue_blocked`, `log_error_burst`, `submit_unconfirmed` |
| Incidents | Fingerprinted, deduplicated, `open → acknowledged → resolved`; log-derived ones stay open until acknowledged or 24 h |
| Repair `restart_daemon` | Never automatic. Dry run returns the plan and a single-use 5-minute token, and is refused while any real turn is running (confirmed-stale sessions excluded). Apply re-checks with the full `botmux observe`, runs `botmux restart`, then counts as verified only when every expected bot (bot rows before the restart, every `fleet-state.json` entry with an appId, and every observed daemon, joined by appId) has a row again, runs a new process, and is online and connected, and no observed daemon is left unmapped; otherwise it returns the missing or unhealthy bots. Dry run and apply run as background jobs (`202` + job id, polled via `GET /api/jobs/:id`) because they can outlast the Dashboard proxy's 30 s response limit; retrying an apply returns the same job, so the restart runs at most once |
| Dashboard `#/plugins/fleet-health` | Status, bots, incidents with evidence, acknowledge / repair buttons, redacted live log, audit log. Reaches the service only through the Dashboard's admin + CSRF proxy |
| CLI | `botmux fleet-health:status`, `botmux fleet-health:incidents [--all]` |

`stale_working` is confirmed only when the session shows `working`, has had no
activity for over 2 h, its pane shows the CLI's own idle footer with no
spinner, no background job runs under the pane, and that same quiet state has
held across checks for at least 60 s. Without that evidence it stays `info`
and offers no repair.

Bot daemons are the `botmux-<name>` rows of `botmux status`, numbered or
custom-named with any Unicode letters or digits, as the host allows
(`botmux-claude`, `botmux-客服一号`). `fleet-state.json` decides what is a bot:
an entry without an appId (such as `botmux-dashboard`) is infrastructure.

The restart guard refuses on any unknown state (failed `status`/`observe`, a
failed daemon probe, fewer observed daemons than running bots, a
`fleet-state.json` bot without a `status` row, an observed daemon whose appId
belongs to no `fleet-state.json` bot — or, without fleet-state, more observed
daemons than bot rows) and passes only sessions proven
idle, dormant, closed, or confirmed stale without queued input.

Mutating service routes (`POST /api/check`, acknowledge, dry run, apply) and
job results (`GET /api/jobs/:id`, which carry the one-time dry-run token)
require the per-plugin token the host injects as
`BOTMUX_PLUGIN_CARD_ACTION_TOKEN`, sent by the Dashboard proxy as
`Authorization: Bearer …`; without a configured token they return 503. Read
routes stay open on loopback for the CLI, which does not receive that token;
their payloads are redacted.

Not included yet: Feishu alert cards, MCP tools / agent diagnosis (deferred),
per-session stale clearing (Botmux has no API for it; the restart is the only
proven fix — the root cause belongs upstream).

## Install

```bash
botmux plugin install github:xidongyuandong/botmux-plugin-fleet-health@v0.1.3
botmux plugin enable fleet-health
botmux plugin service start fleet-health   # mode=auto: also starts with `botmux start`
```

Then open the Dashboard page `#/plugins/fleet-health`.

## Develop

```bash
npm install
npm test                     # build + manifest validation + 108 unit/e2e tests
botmux plugin install . --link && botmux plugin enable fleet-health
botmux plugin service start fleet-health
```

State lives in `~/.botmux/plugins/fleet-health/state/` (`state.json`, `audit.jsonl`).
Logs and `fleet-state.json` are read from the Botmux config directory: the
`BOTMUX_HEALTH_ROOT` override, else two levels above the plugin home, else two
levels above the `botmux` binary. tmux panes are read on the socket named by
`BOTMUX_TMUX_SOCKET` (default `botmux`), as the host does.

## Changes in 0.1.3

Fix from the re-review of 0.1.2 (botmux-ai/plugin-market#7):

- Leaving the plugin page cancels a repair flow. In 0.1.2 a dry run whose last
  poll finished after the page was left still opened the confirmation and,
  if accepted, started the apply. Now a result that arrives after the page is
  gone opens no confirmation and posts nothing; an apply that already started
  keeps running in the service and is recorded in the audit log.

## Changes in 0.1.2

Fixes from the re-review of 0.1.1 (botmux-ai/plugin-market#7):

- Bot names with Unicode letters or digits (`botmux-客服一号`) are monitored and
  verified. 0.1.1 accepted only ASCII names, so such a bot had no incidents and
  the restart guard refused with `status_row_missing`.
- An observed daemon that maps to no known bot refuses the restart
  (`observe_daemon_unmapped:<appId>`), and one that shows up only after the
  restart is reported as `unmapped_daemon` instead of `verified`. Verification
  also waits for a readable `observe`.
- Dry run and apply answer at once with a background job instead of holding
  the request open; the Dashboard polls the job. In 0.1.1 an apply longer than
  the Dashboard proxy's 30 s limit returned `504 plugin_service_timeout` while
  the restart went on in the background. A retried apply returns the same job,
  and a dry run during a running apply is refused.
- The Dashboard shows the proxy's own errors (`error` field) instead of an empty
  reason, lists the bots that failed verification, and keeps the repair button
  disabled while a repair job runs (also after a page reload).

## Changes in 0.1.1

Fixes from the plugin-market review (botmux-ai/plugin-market#7):

- Custom-named bot daemons (`botmux-claude`) are monitored; before, only
  `botmux-<number>` rows were parsed, so named bots had no incidents and were
  left out of restart verification.
- Restart verification checks the expected bot set, so a bot whose row is
  missing after the restart, or whose pid did not change, is reported
  `unverified` with the bot names instead of `verified`.
- Mutating routes require the host Bearer token.
- The config root prefers the plugin home over the binary location, so
  non-standard binary locations no longer point logs at the wrong directory.
- Periodic checks use `observe --active` instead of the full list with task
  states (the plugin never read them); a full `observe` that outgrows its
  buffer is reported as `observe_too_large`.

## Status as of 2026-12-07

| Check | Result |
| --- | --- |
| Unit + replay tests (incl. the 2026-12-04 incident: exactly 6 stale sessions confirmed after 2 checks ≥ 60 s apart, 3 real turns untouched and blocking restart) | pass |
| End-to-end tests (real service process, fake `botmux` binary: healthy, offline, guarded refusal, failed probe, dry-run → apply → verified by new pids, failing restart, LAN unreachable, foreign Host 421, bad JSON) | pass |
| Dashboard bundle rendered in jsdom with React 19 (healthy, incident + guarded repair, declined confirmation, refused plan, degraded/unavailable) | pass |
| Total | 72 / 72 |
| Live install | Botmux 3.59.40, then 3.60.1 after an upgrade during the run; 127.0.0.1 only; survived a fleet restart |
| Dashboard proxy without a login | `GET /api/state` and `POST …/apply` → 401 |
| Independent adversarial review | Round 1: 1 critical, 5 high, 6 medium, 3 low — all fixed. Round 2: all fixed or accepted; 2 new medium (stale confirmation timing, fleet-state fallback) fixed afterwards |
| Shadow run vs an existing monitor, 48 h (2026-12-04 06:39 → 12-06 06:39 UTC) | 319 checks, ~27.6 h actually observed (host sleep), largest gap 5 h 8 min. 4 disagreements, all explained: 1 failed call in the existing monitor; 3 false critical `transport_down` from this plugin while the host slept mid-collection → fixed (alert only after 2 consecutive failures) |
| Re-check after that fix, 12 h (2026-12-06 06:44 → 18:48 UTC) | 153 checks, 12.06 h observed, largest gap 6 min, 0 disagreements, 0 false alerts |
| Real events seen live | Version drift 3.59.40 → 3.60.1 (raised, auto-resolved after the restart); ~10 unconfirmed submits (traced to a prompt-translating plugin, messages were delivered); one transient botmux feedback-maintenance error (below the burst threshold, by design) |
| Release tarball | `npm pack` → installed into an isolated HOME via `botmux plugin install file:…tgz`; installed `dist/` ran standalone |
| Dashboard page in a real browser | Checked by the operator (zh and en follow the Dashboard language) |
| Fault injection on a real fleet | Blocked: needs separate test Feishu apps; covered only by the fake-binary e2e tests |

Known limits:

- A few seconds pass between the final re-check and `botmux restart`; a turn
  that starts in that window can still be interrupted.
- A bot that was stopped on purpose keeps `pid` empty, so a restart reports
  `unverified` for it (conservative false negative).
- A dry run from a second browser tab replaces the outstanding token.
- Log reading keeps up to roughly 34 KB/s per file; beyond a 64 MB backlog it
  skips ahead and reports `monitor_degraded`.
- Redaction is pattern based and cannot catch every secret; the service runs
  as the Botmux host user; only macOS + tmux backend has been exercised.
