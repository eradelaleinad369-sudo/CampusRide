# CampusRide Network backend handoff

Builder Circle · Backend PRD v1 · Branch `backend-prd-v1`

## What changed

The backend PRD supersedes the original handoff on offers. A location with four available riders is eligible, but only a driver with a matching live offer can accept. The dashboard now renders the offer and sends Ignore through its adapter. The team's decision requires **four to reserve and at least three to complete**. Expiry never resets the timer. One or two riders keep their reservations until cancellation or expiry. Zero closes the trip automatically. The existing warning and confirmation button reflect this rule. No layout, CSS, route, navigation or public TypeScript model changed.

The original pilot used global revision notifications and HTTP refreshes. Authenticated Convex queries now deliver snapshots directly. The file layout groups shared credentials in `write.ts`, role checks in `auth.ts`, and reusable transitions in `assignments.ts`. Simulation runs outside deployable code so the production function set has no test entry points. Structured replay records hold JSON versions of safe frontend responses. Operational timestamps are Unix milliseconds. Serializers emit UTC ISO-8601. Lagos reporting days begin at 23:00 UTC on the previous date.

## Setup and deployment

1. Use Node 24 and `npm ci`. Set up a separate Convex **development** deployment. The verified target was [earnest-seal-342](https://dashboard.convex.dev/t/daniel-aledare/campus-ride/earnest-seal-342). This workspace already has its private settings. The downloadable source deliberately has none.
2. Copy `.env.example` to a private `.env.local` with owner-only permissions. Set `NEXT_PUBLIC_CONVEX_URL` to the browser-accessible deployment URL. For CLI account selection, use `CONVEX_DEPLOYMENT=dev:<deployment-name>`. For the key-based procedure below, supply a matching development `CONVEX_DEPLOY_KEY` through a secret manager for the CLI only. Keep it out of the Next.js process.
3. Generate a unique 256-bit `RIDE_SECRET` for a new environment. Store the same value in the Convex dashboard and the Next.js secret store. Back it up. It protects gateway calls, password salts, device and session digests, and reset credentials. Replacing it without migration breaks those lookups. Reuse the existing value for an existing deployment.
4. Run `node --env-file=.env.local scripts/configure-auth.mjs` with the matching dev key. This creates a 3072-bit RSA key if missing and publishes only the public JWKS data URI to the deployment as `RIDE_JWKS`. On an existing deployment restore its private `RIDE_SIGNING_KEY` first. Generating another key replaces the verification key. The issuer is the exact Convex cloud URL with no trailing slash. Behind a proxy set `RIDE_ORIGIN` to the exact HTTPS frontend origin. The optional Convex setting `OFFER_MS` defaults to 60000 and is clamped to 10000–300000.
5. Run tests and type checking. Check that the deployment key is scoped to the intended dev target. Run `npx convex dev --once` with that development selection, or use the development-key CLI push below. Never run an unqualified deploy with production credentials. Regenerate and commit `convex/_generated` after API changes.
6. For a **fresh** database supply `ADMIN_EMAIL` and a unique `ADMIN_PASSWORD` of at least 12 characters privately, then run `npm run bootstrap`. Unset those values and the deploy key. For this existing pilot the one original admin was migrated with `write:migrateAdministrator`. Do not bootstrap it again.
7. Run `npm run dev`. Use `/admin/login` for driver provisioning and `/driver/login` for drivers. Use separate browser profiles for separate identities. HTTPS is required for production cookies. Build with the correct public URL already configured.

The following key-based guard is specific to this pilot. The CLI command targets the deployment encoded in the key. Keep production credentials out of the shell.

```sh
case "$CONVEX_DEPLOY_KEY" in
  dev:earnest-seal-342\|*) npx convex deploy --yes ;;
  *) echo 'Expected the pilot development key' >&2; exit 1 ;;
esac
```

### Separation and rollback

Development uses Convex Cloud. The simulator is an independent local Convex deployment on loopback with disposable SQLite storage. Production needs its own deployment, secrets, approved release and frontend configuration. No production deployment or Vercel change was made.

Before a release, save a database export and the matching application revision, environment settings and signing key. Rehearse restoring into an isolated deployment. Roll back a compatible change by restoring the matching frontend and Convex code together. For schema changes, stop writes, export current data, restore the previous compatible snapshot into an isolated deployment and reconcile newer records before switching traffic. The previous pilot commit `3ed88cc` uses incompatible tables, string timestamps and a different authentication flow. Do not push its schema over the new data. Prefer a forward fix for this migration. The migration checks that exactly one original administrator exists, moves its credentials in one transaction, and is safe to rerun after the old table empties.

## Data and function reference

| Module | Functions and responsibilities |
| --- | --- |
| `student.ts` | Public `getLocationSummaries` exposes aggregates. Signed `getMeRequest` resolves only the current device. Gateway `enqueue` records the request, cooldown, scheduled work, event and replay receipt atomically. The gateway adds a fresh `locationSummary` after commit. The original `createRequest` remains compatible for existing integrations. |
| `driver.ts` | Signed `dashboard` returns the current assignment, summaries and offer. `acceptAssignment` checks a live offer and reads the first four unexpired waiting rows in one mutation. `markEnRoute`, `completePickup` and `cancelAssignment` require ownership and legal transitions. |
| `recommendations.ts` | Signed `getMyRecommendation` reads an offer. Gateway `presence` and `ignoreRecommendation` update availability. Internal `generateRecommendations` and `expireRecommendation` call the shared reconciliation helper. It keeps at most floor(waiting / 4) offers per point and one per driver. Rank by available count, earliest creation time, then point ID. Ignore and timeout suppress that point for two minutes. |
| `admin.ts` | Signed `overview`, `requests`, `assignments`, `drivers` and `activity` check the administrator role. `createDriver`, `setDriverActive`, `resetDriverPassword` and `forceCancelAssignment` are gateway mutations. `driverEmail` is an admin-only gateway lookup for hashing a replacement password. Deactivation cancels an open trip, returns valid riders, revokes sessions and withdraws offers. |
| `write.ts` | `login` and `logout` serve both roles. Internal `bootstrap` initializes a fresh database. Internal `migrateAdministrator` only handles the verified single-account legacy pilot. |
| `read.ts` | Gateway `snapshot` supports imperative reads from the original adapters. Live hooks use generated query references through `lib/realtime/watch.ts`. |
| `internal.ts` and `crons.ts` | `expireRequest` runs at 10 minutes for expiry and again at 20 minutes to clear the cooldown reference. `endSession` revokes a session at eight hours. `expireRequests` sweeps up to 100 overdue rows per active status each minute. `expireRecommendations` reconciles each minute. `pruneIdempotencyKeys` runs hourly, removing up to 500 keys older than 24 hours and bounded batches of expired sessions and login limits. |
| `assignments.ts` | `activeTrip`, `tripView`, `expireOne` and `finish` share live-count, cancellation, expiry and pickup logic. They are helpers, not callable endpoints. |

**Tables and indexes.** `devices.by_token` maps a token digest to the latest request. The queue uses `requests.by_status_point_created` to preserve FIFO across expiry changes. Requests leave the queue after 10 minutes. The device cooldown lasts 20 minutes from submission, including after expiry or pickup. Status/deadline, device, assignment, creation and close indexes support sweeps, limits and reporting. `drivers` references `userProfiles` and the active assignment. `users` remains empty after migration. Presence uses active status and last-seen time. `sessions` and `attempts` index credentials and deadlines. `assignments` indexes open trips, driver/status and point/status. `recommendationOffers` indexes pending offers by driver, point and expiry. `events` indexes event time, actor and point. `idempotencyKeys` indexes scope/key and creation time. See `convex/schema.ts` for field validators and all indexes.

**Subscriptions.** The student channel uses `student.getMeRequest`. The three location channels select from `student.getLocationSummaries`. Driver and admin channels use `driver.dashboard` and `admin.overview`. Filtered history subscribes to the corresponding admin query. The provider waits for authentication and a current snapshot before reporting live. Driver visibility heartbeats run every 20 seconds with a 45-second lease. They do not poll for demand. A hidden tab releases presence. Closing a tab abruptly relies on the lease.

## Security and limits

- Next.js requires JSON, a custom same-origin header and origin checks. Random long-lived browser identifiers use HttpOnly, SameSite=Lax cookies on path `/` with Secure in production. The device cookie lasts one year. Local storage holds a display receipt only. Clearing cookies or using another browser can bypass browser-scoped cooldown. There is no physical-device tracking.
- The gateway issues three-minute RS256 JWTs for reactive reads. Convex verifies issuer, signature and audience `campusride`. The subject and session claim are opaque HMAC digests. Neither raw cookie is exposed to JavaScript. Protected queries resolve current database sessions, profiles and roles. Gateway mutations require the server secret and derive identity from cookies. Treat short-lived JWTs as sensitive. See [Convex custom JWT documentation](https://docs.convex.dev/auth/advanced/custom-jwt) and the installed SDK guide in `node_modules/convex/docs/auth/advanced/custom-jwt.mdx`.
- Node scrypt uses a keyed per-email salt. Sessions are capped at ten per account. Five failed attempts per email trigger a five-minute limit. Request bursts across the pilot are capped at 100 per ten seconds. Add edge throttling before public rollout, particularly before scrypt and token issuance. A distributed burst could consume the shared quota.
- Replay checks cover the subject, operation, UUID and SHA-256 of the flat validated business input. A password reset deterministically derives the temporary password on the server for that key. Convex keeps hashes and safe results. No token or readable password is in replay storage. Share temporary credentials privately. The existing frontend has no self-service password rotation or mandatory first-login change.
- Each history call returns up to 50 matches, scanning up to 500 rows after a creation-time cursor. Continue while `nextCursor` has a value, including on a sparse page. The current screens request the first page. A pagination UI would be separate presentation work. Daily totals combine dailyStats and uncounted closures since Lagos midnight. compactToday runs every minute and processes 250 records per transaction. The older hard stops on live rows are removed. Convex transaction limits still apply. See QUEUE-RELIABILITY.md.
- Keep cancellation reasons free of student details and secrets. No student profile fields, payments or self-registration were added. Audit event and operational history retention require a team policy. The simulator and local environment files must never be distributed with source.

## Isolated demonstration

Use a recent [Convex local backend binary](https://github.com/get-convex/convex-backend/releases) supporting `keygen admin-key`, Node 24, OpenSSL, curl, Python 3 with Playwright and Chromium on PATH. Stop other Next development instances in this checkout. Start a fresh simulation from the repository root.

```sh
CONVEX_LOCAL_BINARY=/absolute/path/to/convex-local-backend npm run simulation
```

In another shell run `npm run demo`. The simulator starts a new temporary database on 127.0.0.1 ports 3230 and 3231 and Next.js on 3020. It uses separate credentials and no cloud key. The bootstrap script checks the local deployment address and key prefix. The demo verifies the issuer before creating test accounts. It runs once per empty database. Stop the first process with Ctrl+C and restart for a fresh scenario. Keep its temporary directory and ignored `.env.sim*` files private.

The script provisions five drivers, creates 22 real browser-scoped requests, checks offers, races three accepts and tests pickup, offline recovery and force cancellation. For a controlled expiry exercise, run `npm test -- -t "expired|deadline|expiry"` with a fake clock. Real simulator requests retain the 10-minute lifetime. No test-only clock or arbitrary data mutation endpoint is deployed.

## Phase reports and verification

Each row records the implemented functions, changed files, checks, and next gate. The function table above gives the full public and internal names. The implementation phases shared a final verification gate because the generated API, schema and gateway had to compile together.

| Phase | Created and modified | Checks and findings | Security, blocker and next step |
| --- | --- | --- | --- |
| 0. Audit | Created branch `backend-prd-v1` from `3ed88cc`. Reviewed the requested PRDs, instructions, models, adapters, cookies, hooks, proxy, environment and dependencies. No implementation changes. | Baseline type check, build and 2 tests passed. Development had one admin and no requests, assignments or active sessions. | Preserve the admin. Local recommendations and UTC stats conflicted with the PRD. Proceed to schema. |
| 1. Foundation | Added `convex/lib/constants.ts`, `validators.ts`, `idempotency.ts`. Updated schema, generated API, package manifest and lockfile. | Simulator rejected a literal-key record validator. Corrected the map and verified schema deployment. | Only server-selected points index the cooldown map. Proceed to authentication. |
| 2. Authentication | Added `auth.config.ts` and `scripts/configure-auth.mjs`. Updated `convex/auth.ts`, `write.ts`, `lib/auth/crypto.ts`, `app/api/ride/route.ts`, `.env.example`. | Checked SDK authentication documentation. Later identity, role, login throttling, revocation and migration checks passed. | No real credentials in code. Proceed to requests. |
| 3. Passenger requests | Added `student.ts` and `lib/demand.ts`. Replaced `queue.ts`. Updated `internal.ts` and `crons.ts`. | Later tests passed for duplicates, input mismatch, cooldown, expiry, history and isolation. | Device identity is browser-scoped. Proceed to reservations. |
| 4. Offers and trips | Added `driver.ts`, `recommendations.ts`, `assignments.ts`. Updated scheduler functions. | Capacity, FIFO, concurrent acceptance, duplicate transitions and 3/2/0 remaining riders passed. A capacity fixture initially expired the offers before measuring demand. Corrected the fixture to establish presence before the demand drop. | Team approved minimum three. Proceed to admin recovery. |
| 5. Administration | Added `admin.ts`. Updated `read.ts` and `write.ts`. | Simulator push passed. Type checking found three obsolete integration references. Later deactivation, force cancellation, Lagos boundary and serialization tests passed. | Revoke sessions on disable and reset. Resolve integration references in phase 6. |
| 6. Integration | Added `lib/realtime/watch.ts`. Updated provider, API client, driver and student adapters, hooks, gateway and driver page behavior. Preserved channel definitions, admin adapter signatures and `types/api.ts`. | Type check passed. A loopback origin mismatch was corrected. An initial dashboard remount could drop presence and was corrected before the final browser run. | Keep cookies server-side. Proceed to full tests. |
| 7. Verification | Expanded `tests/queue.test.mjs`. Added `scripts/local-simulator.sh`, `simulation.mjs`, `demo.py` and npm commands. | 17 Vitest cases passed, 0 failed. The final isolated Chromium run, TypeScript and optimized Next.js build passed. | Synthetic data stayed local. Development migration and signed read checks passed. Proceed to handoff. |
| 8. Handoff | Updated README and created this guide. | Checked clean diffs and source archive membership. No runtime functions added. | No remaining blocker for a controlled local demo. Production rollout requires separate approval and its own configuration. |

### Evidence by PRD test identifier

- B-001 through B-026 and B-029, B-031 through B-034 are grouped in `tests/queue.test.mjs`. The additional migration check preserves the legacy admin's role and password hash. API compatibility checks cover representative serializers plus static compilation. These are not exhaustive runtime checks of every possible filter combination.
- B-027, B-028 and B-030 ran in isolated Chromium contexts against a real Convex instance. Clearing local storage and reloading retained the request. Admin waiting reached 22. Uphill, Downhill and Agric received 3, 1 and 0 pending offers respectively. The fifth driver had none. Three distinct assignments reserved 12 riders concurrently. After offline recovery the admin saw 10 waiting. Student assignment, en route and pickup snapshots, driver incoming totals and administrator force cancellation passed.
- Development deployment `earnest-seal-342` accepted the function bundle. The existing administrator signed in after migration. A signed overview returned three locations and zero waiting riders. A new signed student identity returned `none`. The verification session was logged out. The multi-browser scenario ran locally, not against the cloud account.
