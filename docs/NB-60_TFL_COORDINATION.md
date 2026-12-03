# Shared TfL quota and cache rollout

## Production settings

The existing beta uses its server-only `TFL_API_KEY` when `NEXTBRANCH_TFL_COORDINATION` is unset or `legacy` and the coordinated settings are absent. Keep the existing `NEXTBRANCH_API_PROTECTION` and host rate limits in both modes.

| Coordinated setting | Required value |
| --- | --- |
| `NEXTBRANCH_TFL_COORDINATION` | `redis` |
| `TFL_COORDINATED_API_KEY` | A separate server-only TfL key with a verified allowance, distinct from `TFL_API_KEY` |
| `TFL_COORDINATION_REDIS_URL` | HTTPS Redis REST endpoint supporting `EVAL` and database time on one authoritative writable store |
| `TFL_COORDINATION_REDIS_TOKEN` | Server-only credential for that store |
| `TFL_COORDINATION_OUTSIDE_RESERVE` | Whole number from 0 to 400. Default 0. Reserve every independently enforced rolling-minute attempt outside this backend that uses the coordinated key. |

Partial or conflicting settings fail closed. Use the same store, same key and same budget settings across all coordinated deployments that overlap. A different store splits the limit. Keep legacy deployments, older builds, staging tests, and capture scripts on distinct credentials unless any use of the coordinated key is measured and independently capped within the outside reserve.

## Limits, timing and retention

- At zero outside reserve, 400 total reservations include at most 300 arrivals for all departures and journeys, with at most 200 of those for automatic widgets. This leaves room for 100 foreground arrival attempts within the arrivals budget and 100 other attempts within the total. With an outside reserve, the total is 400 minus the reserve, arrivals are capped at the lesser of 300 and that total, and background arrivals are capped at arrivals minus 100, floored at zero. Topology and timetable misses, retries, and failures that reach TfL all count. The automatic widget declares background priority. Manual widget requests use foreground priority and share the inbound and outbound protections.
- Each reservation authorizes at most one uncached Node HTTPS request to TfL. A send must occur before 999 ms have elapsed since Redis admission began, including DNS, TCP and TLS. The remaining millisecond covers Redis timestamp rounding. The service waits for the secure connection and checks the reservation immediately before writing HTTP headers. If the allowance expires after admission, its slot remains spent and no HTTP request is sent. Redirects and HTTP 421 do not replay the request. The 61-second reservation window covers the send allowance against the rolling 60-second attempt limit. `tfl_fetch_attempt` marks the send, and `reservation_expired` records a spent allowance with no HTTP bytes sent. Initial or total limiter-record loss triggers a 61-second drain. Use a store that preserves acknowledged writes through failover and keeps the limiter record from eviction. A partial rollback of acknowledged reservations can invalidate the cap.
- TfL 429 responses use the valid `Retry-After` or 30 seconds when absent or invalid. An owner holds the shared cooldown write through one bounded, idempotent retry even if the requesting client leaves. Each write has up to one second. The same process defers admissions while the write is unresolved and through the cooldown if both writes fail. An already admitted request elsewhere can dispatch before the cooldown is recorded. Persistent cooldown-write failure while admissions still work elsewhere leaves the shared cap in effect and can allow calls before the cooldown elapses.
- Successful exact line/stop arrivals are reusable for 10 seconds and retained for 90 seconds. Publication transit can extend Redis retention slightly. Responses preserve the original per-feed `fetchedAt`. Owners have a 12-second claim and failures have a two-second priority-aware retry delay. Followers wait up to 2.5 seconds, plus a bounded acquisition call when eligible. Validated auxiliary responses are cached for 12 hours. There is no scheduled warming. Stale fallbacks include only still-future usable predictions. The web flags explicitly stale metadata even under 30 seconds, names unavailable services, and retains successful sibling rows. On a partial result with no rows, the empty message applies to the available services.
- The launch age target is at most 30 seconds, measured separately from the UI rules. Native age is stale above 60 seconds. Widget freshness expires at 60 seconds and a delayed wake shows the last visible rows with that original expiry. Request failure, offline status and selected-feed metadata also affect freshness. TfL generation time remains a separate diagnostic and countdowns derive from expected arrival.

## Reproduce and roll out

Run from the repository root with Node 24 and installed dependencies. The replay uses synthetic and saved responses with no TfL access.

```sh
npm test -- src/lib/tfl src/app/api/departures src/app/api/journey
npm test -- src/components/Home.test.tsx src/components/Home.rate-limit.integration.test.tsx src/components/DepartureBoard.test.tsx
npm --prefix native test
npm --prefix native run typecheck
CI=1 EXPO_NO_TELEMETRY=1 EXPO_PUBLIC_NEXTBRANCH_API_URL=https://example.invalid EXPO_PUBLIC_NEXTBRANCH_WIDGET_PROTOTYPE=1 npm --prefix native run export:ios -- --output-dir /tmp/nextbranch-nb60-ios
swiftc -frontend -parse native/widget/DepartureRefresh.swift
```

The backend replay passed 164 tests, with three local skips for the real Redis scripts. The offline Node HTTPS replay sent one request after a 998 ms handshake and zero HTTP bytes at 999 ms and 1,406 ms. The web suites passed 78 and the native suite passed 577, including 186 focused native and widget cases. Typecheck, Expo iOS export and Swift syntax parsing passed. A shared simulator counted exactly 200 background arrivals, 100 further arrivals and 100 other attempts, then zero new attempts at 60,999 ms across a replacement client. The replay exercises separate route/client instances in one process. Real Redis EVAL is wired into the Verify workflow with a Redis 7.4 service. To repeat locally with a dedicated Redis 7.4 instance, run `NEXTBRANCH_TEST_REDIS_HOST=127.0.0.1 npm test -- src/lib/tfl/coordination-redis.test.ts`. [Verify workflow](../.github/workflows/verify.yml)

Before activating coordinated production traffic, verify the real Redis suite and run staging with simulated TfL and two overlapping deployments. Exercise the shared 400 budget, owner lifetime after disconnect, initial drain, timeout and Redis loss, and 429 recovery. Capture the simulator attempt count and redacted `tfl_fetch_attempt`, `tfl_coordination` and `tfl_snapshot_delivery` events for attempts, reuse, deferrals, cooldowns and both ages. The events omit keys, URLs, station identifiers and user details. Apply the launch age target to API deliveries and healthy open-board time and record stale, unavailable and failed intervals alongside the denominators. On a supported device, check the prototype widget's automatic and manual request modes and delayed-wake behavior. Swift parsing and Expo export establish syntax and JS bundling. CoreSimulator was unavailable on the verification host.

Record the candidate SHA, CI and staging run links, deployment identities, shared-store and policy confirmation, and observed rolling-window results before changing production settings. For rollback, the prior legacy deployment can use its own legacy credential. A coordinated rollback must use a compatible candidate and the same store and budget. A coordination outage stays closed to uncoordinated attempts using the coordinated key. No production configuration or key was used for the fixture verification.
