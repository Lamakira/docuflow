# Database idle polling verification

## Scope and safety

Source-level inventory and local, database-free verification of recurring query sources. No production queries, migrations, environment changes, or publishing were performed. No visual layout or feature was changed.

## Recurring query inventory

| Source | Previous cadence | Current cadence |
| --- | --- | --- |
| HTTP stale-running-timer scan | 2 minutes | 30 minutes |
| HTTP paused-timer expiry scan | 2 minutes | 30 minutes |
| HTTP due reminder dispatch | 1 minute | 30 minutes |
| HTTP Daily Update nudge scan | 1 minute | 30 minutes |
| Worker empty queue claims | 1 second | 30 minutes after the queue drains |
| Worker scheduler ticks: reminders, stale timers, Daily Update nudges, billing drift, trial lifecycle, account erasure | 1 minute | 30 minutes, with existing due checks, leases and occurrence deduplication retained |
| Web active timer / timer-list reads | 10 seconds | 6 minutes, visible tab only |
| Web device lists (both interfaces) | 15 seconds | 6 minutes, visible tab only |
| Web notification list | 1 minute | 6 minutes, visible tab only |
| Web Time page: today's breakdown and history while running | 1 minute | 6 minutes, visible tab only |
| Pending document/video transcript status | 3 seconds | 6 minutes, visible tab only, stops once no work is pending |
| Pending audio transcript status, all three players | 2 seconds | 6 minutes, visible tab only, stops at completed/error |
| Desktop timer reconciliation, also refreshes worked-today totals | 5 seconds | Carried by the heartbeat, no poll of its own; command-triggered sync remains immediate |
| Desktop device/policy heartbeat while no timer runs | 1 minute | 1 minute while someone is at the computer; otherwise at least 30 minutes between attempts, including failures |
| Desktop worked-today refresh | 60 seconds, 15 seconds near midnight | 30 minutes while idle; existing active cadence and day-change/command refreshes retained |
| Desktop deleted-capture sweep | 5 minutes | 30 minutes |
| Desktop Activity screens, both interfaces | 1 minute | 6 minutes, visible window only |
| Runtime PostgreSQL pools, both drivers | Implicit driver defaults | Explicit `min: 0`, `idleTimeoutMillis: 10000`, `keepAlive: false`; no keepalive SQL |

Six minutes rather than exactly five leaves room beyond the stated five-minute database-idle threshold.

2026-12-28: the desktop heartbeat is back to one a minute while someone is at the computer. At 30 minutes, a Timer started from the web went unseen (missed captures) and the Device showed Offline.

## Sources that did not need changes

- `/health` already answers from process/build information before authentication without a database query. The container liveness check calls it.
- There is no remaining `connect-pg-simple` session store, recurring session-pruning query, application SQL keepalive, or cron schedule in the production runtime.
- Database role and RLS invariant checks run on startup, not on a periodic timer.
- Desktop SyncWorker checks local SQLite every 30 seconds and returns before contacting the server when there are no queued timer commands, activity events or screenshots. Its short retries apply to actual queued work, not an empty remote queue.
- Web/desktop heartbeats while a timer is running, screenshot uploads and activity batches represent active tracking, not an idle app. Desktop heartbeats while someone is at the computer also continue with no timer. Tracking traffic was retained to avoid losing tracked time or evidence.
- Browser timer counters, recording counters, desktop policy-display reads, activity sampling, idle detection, paused reminders, capture scheduling, and multi-tab leader election are local timers, not idle database queries. Auth-configuration retries are bounded and read static configuration; transcript-browser waits occur only during actual transcription work.
- GitHub workflow health calls are CI checks rather than recurring production database jobs.
- Mutation invalidations, timer-command sync, focus/visibility reconciliation and user-initiated loads remain event-driven.

## Executed checks

- `npm run check`: passed.
- `npm run build`: passed. The bundler reports its existing CommonJS/import-meta warnings.
- `npx vitest run --config tests/idle-polling.config.ts`: **51 passed across 6 files**. Includes eight new idle-polling checks and existing desktop timer reconciliation, pause, switch, no-timer reminder and hidden-tab tests.
- Regression checks cover the pool/scheduler configuration, a static health handler, visible-only raw-fetch polling and cleanup, idle heartbeat backoff, continuing active timer heartbeats, failed idle heartbeat backoff, and stopping a pending startup heartbeat.
- Full `npm test` was attempted with an explicit loopback-only test database URL and remote test access disabled. It was blocked during global setup by `ECONNREFUSED 127.0.0.1:5433`; database-backed suites did not run. The harness migrates and resets its database, so no shared or production database was substituted.
- `git diff --check`: passed.
- The four changed desktop files passed TypeScript/TSX syntax transformation with esbuild. A packaged desktop release and full desktop type check were not performed; desktop-specific dependencies are not installed here.

## Verification limits and timing consequences

These results verify source behavior and the local build, not a reduction in live database billing. The production service was not queried or restarted, and the signed-in UI was not exercised.

The local `/health` screenshot attempt returned connection refused because the preview workflow was not running. It was not started against the configured database URLs; runtime verification remained database-free.

Due reminders and newly queued jobs may wait until the next 30-minute scan. Jobs already found continue draining without a sleep between jobs. Paused expiry still ends time at the recorded pause; daily nudges retain their workspace workday and persistent deduplication checks. Worker shutdown cancels the longer sleep immediately.

Changes affect published services only after their next release; worker deployments and installed desktop clients have independent releases. Existing older desktop binaries can continue sending their old frequent polls. An actively tracking timer, a desktop agent with someone at the computer, visible client polling, external monitoring of authenticated endpoints, or other database consumers can still keep the database active. No claim of uninterrupted database sleep is made for those cases.
