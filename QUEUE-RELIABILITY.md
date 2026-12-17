# CampusRide queue reliability

## Review outcome

On local Next.js and a fresh local Convex database, 160 attempts at concurrency 40 went from 50 accepted and 110 unexpected failures to 100 accepted and 60 intentional throttles. No unexpected request failures occurred on the last two runs. Final p95 was 1,568 ms for successful submissions and 1,636 ms across all responses. The slowest response took 3,418 ms. Internal conflicts still occurred and were retried. The test proves neither hosted capacity nor an uptime guarantee.

The last run started with 10 waiting passengers left by a browser simulation. All 200 page reads and 180 session creations succeeded. A warmup submitted 20 requests before a 10.5 second pause. All 50 public demand subscribers converged on 130 waiting after the burst. Ten duplicate attempts returned ACTIVE_REQUEST_EXISTS. The load script checks aggregate convergence and deadlines, not individual update latency.

Run the isolated simulator described in BACKEND.md and execute `node scripts/load-local.mjs` from a second shell with Node 24. Use a fresh database without competing traffic. The script verifies the local JWT issuer before creating rides. Run the browser demo separately on an empty database. For the production build on loopback HTTP, the local test harness explicitly forwarded the browser context's cookies on Playwright API calls because its HTTP client omitted Secure cookies. Production cookie settings were unchanged.

## Request path

- Each Next.js instance allows six concurrent writes and up to 128 queued calls. This is backpressure only. The database enforces all invariants across instances. Domain errors are returned immediately. Other failures have at most two jittered retries with the same identity and key.
- Convex checks the device and idempotency key and enforces a rolling 100 admissions per ten seconds. Twenty indexed lanes hold five admissions each. If a lane fills, the mutation probes the others before denying a request. Legacy records without a lane consume budget during rollout. This is still a shared campus quota.
- A successful receipt is stable across retries. The gateway refreshes the public summary separately, so its count can change on replay. If this second read fails, reconcile the device subscription or retry the same key. The underlying request may already be committed.
- Submissions share one offerWork marker and a scheduled pass after 350 ms. The minute recovery job also handles outstanding work. Acceptance always validates the offer, driver and four oldest unexpired waiting requests atomically. Existing valid offers consume capacity first. New offers follow ascending lastSeenAt among eligible drivers, with creation order breaking ties. Stops rank by available count descending, oldest request first and then ID. Driver GPS and distance are not used.
- The visible dashboard reports presence every 20 seconds. Eligibility expires after 45 seconds without presence. Offers default to 60 seconds. Ignoring or letting an offer expire skips the stop for two minutes. Initial reservations need four, while pickup requires at least three valid riders and a matching expected count.
- Indexed expiry reads count active requests. At the current rate and lifetime, the theoretical upper bound is 6,000 active requests campus-wide. Daily totals combine compacted and uncounted rows in one snapshot. Cleanup continues in batches when retention work exceeds 500 records. All live scans still cost reads and remain subject to Convex execution, document and bandwidth limits.

## Release

1. Test in hosted staging with multiple frontend instances, sustained arrivals, online drivers and expiry waves. Measure retries, queue latency, read usage and job backlog. Verify backups and alerting. The higher end of the active range has not been load tested.
2. Publish the Convex schema, indexes, functions and cron schedules first. Wait for indexes to be ready and test the original gateway. Then release Next.js. Merging frontend code alone can break submissions if the new functions are missing.
3. Verify identity, creation, demand, offer acceptance, pickup and cancellation. Monitor application error codes even for HTTP 200 responses.
4. Roll back the frontend first. Retain compatible backend functions, optional fields and new tables while scheduled jobs drain. Reverting to a strict older schema without migrating new fields and receipts can fail validation. Keep the additive schema and deploy a compatible corrective patch.
