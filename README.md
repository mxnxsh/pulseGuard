# PulseGuard — Backend

API monitoring and incident-management SaaS. **JavaScript CommonJS only** (no
TypeScript). This folder is the backend: Express API + BullMQ worker + MySQL
migrations + tests.

The web frontend lives in the sibling [`../frontend/`](../frontend) folder with
its own `package.json` and tooling.

See [`../PROJECT_MASTER_PLAN.md`](../PROJECT_MASTER_PLAN.md) for the full plan
and phase roadmap.

## Requirements

- Node.js 20+ (developed on Node 24).
- Docker (optional, for local MySQL + Redis).

## Setup

```bash
# From this folder (backend/)
npm install

# Create your local environment file
cp .env.example .env   # Windows: copy .env.example .env

# (Optional) start local MySQL + Redis via the bundled compose file
docker compose up -d
```

## Running

```bash
npm run dev     # start the API with auto-reload (nodemon)
npm start       # start the API once
```

The API listens on `PORT` (default `3000`).

## API contract & operational docs

- OpenAPI 3 spec: [`apps/api/src/docs/openapi.yaml`](./apps/api/src/docs/openapi.yaml)
  — also served live at `GET /api/v1/openapi.yaml`.
- Operations runbook: [`docs/OPERATIONS.md`](./docs/OPERATIONS.md) — deploy,
  migrate, backup, restore, rollback, retention, observability, DR drills.
- Security review: [`docs/SECURITY_REVIEW.md`](./docs/SECURITY_REVIEW.md) —
  checklist across auth, tenancy, SSRF, rate limits, secrets, error handling,
  log discipline, and known limitations.
- Postman collection: [`docs/PulseGuard.postman_collection.json`](./docs/PulseGuard.postman_collection.json)
  and [`docs/PulseGuard.postman_environment.json`](./docs/PulseGuard.postman_environment.json)
  — import both, run **Auth → Register**, then everything else works (IDs are
  auto-captured by test scripts).
- Post-project backlog: [`../docs/FUTURE_SUGGESTIONS.md`](../docs/FUTURE_SUGGESTIONS.md).

## Retention & maintenance

`monitor_check_results`, `notification_deliveries`, and `refresh_tokens` grow
over time. A pruning script trims them based on env retention windows
(`CHECK_RESULT_RETENTION_DAYS`, `REFRESH_TOKEN_RETENTION_DAYS`,
`NOTIFICATION_DELIVERY_RETENTION_DAYS`):

```bash
npm run maintenance:prune
```

Run daily off-peak via cron / systemd timer / your scheduler.

## Production build

Multi-stage Dockerfile bundles both processes into one image:

```bash
docker build -t pulseguard-api:latest .
docker run --env-file .env.prod pulseguard-api:latest     # API
docker run --env-file .env.prod pulseguard-api:latest \
  node apps/worker/src/worker.js                          # Worker
```

See [`docker-compose.prod.yml`](./docker-compose.prod.yml) for a reference
topology and [`docs/OPERATIONS.md`](./docs/OPERATIONS.md) for the runbook.

## Health endpoints

- `GET /api/v1/health/live` — liveness. Returns `{ "status": "ok" }`.
- `GET /api/v1/health/ready` — readiness. Returns status, uptime, and dependency
  checks (database always; Redis when the queue is enabled).

## API endpoints

All routes are prefixed with `/api/v1`. List endpoints accept `?page` and
`?pageSize` (max 100) and return `{ data, pagination }`.

### Auth (`/auth`)

- `POST /auth/register` — create account (also creates a default organization +
  owner membership), returns `{ user, accessToken, refreshToken }`.
- `POST /auth/login` — returns `{ user, accessToken, refreshToken }`.
- `POST /auth/refresh` — rotate refresh token, returns a new token pair.
- `POST /auth/logout` — revoke the presented refresh token's family (204).

### Users (`/users`)

- `GET /users/me` — authenticated user's profile.

### Organizations (`/organizations`) — "workspace" tenant boundary

- `GET /organizations` — organizations the caller is a member of (paginated).
- `POST /organizations` — create an organization (caller becomes `owner`).
- `GET /organizations/:orgId` — get one (members only; 404 for non-members).
- `PATCH /organizations/:orgId` — update (requires `admin`+).

### Projects (`/organizations/:orgId/projects`)

- `GET .../projects` — list projects in the org (members; paginated).
- `POST .../projects` — create (requires `engineer`+).
- `GET .../projects/:projectId` — get one.
- `PATCH .../projects/:projectId` — update (requires `engineer`+).

### Monitors (`/organizations/:orgId/projects/:projectId/monitors`)

- `GET .../monitors` — list monitors in the project (members; paginated; `?status=` filter).
- `POST .../monitors` — create (requires `engineer`+). Body: `name`, `url`,
  optional `method` (GET/HEAD/POST/PUT/PATCH/DELETE/OPTIONS — Phase 15),
  `intervalSeconds`, `timeoutMs`, `expectedStatusMin/Max`, `requestHeaders`,
  `requestBody` (Phase 15, ≤256KB, may embed `${{secrets.NAME}}`),
  `assertions` (Phase 15, ≤20 per monitor).
- `GET .../monitors/:monitorId` — get one.
- `PATCH .../monitors/:monitorId` — update (requires `engineer`+).
- `POST .../monitors/:monitorId/pause` — set status to `paused` (`engineer`+).
- `POST .../monitors/:monitorId/resume` — set status to `active` (`engineer`+).
- `POST .../monitors/:monitorId/run` — enqueue an on-demand check (`engineer`+).
  Returns `202` with `{ checkId, enqueued: true }` when the queue is enabled, or
  `200` with `enqueued: false` when it is disabled.
- `DELETE .../monitors/:monitorId` — delete (`engineer`+, 204).
- `GET .../monitors/:monitorId/checks` — paginated check history. Optional
  `?status=` filter (`success` / `failure` / `timeout` / `blocked`). Phase 15:
  each row now includes `responseHeaders`, `responseBodyPreview` (truncated to
  `CHECK_BODY_PREVIEW_BYTES`), `responseSizeBytes`, `certExpiresAt`, and
  `failedAssertions`.
- `GET .../monitors/:monitorId/summary?window=1h|24h|7d|30d` — uptime %,
  latency min/avg/max, per-status counts over a rolling window. `uptimePercent`
  is `null` when the window has no data (never a misleading 0 or 100). Latency
  stats are computed over successful checks only, so timeouts don't skew the
  average.

Monitor targets are validated for SSRF safety at create/update: only
`http`/`https`, no embedded credentials, and the hostname is DNS-resolved with
every resolved IP checked against blocked ranges (private, loopback, link-local,
multicast, reserved, and cloud metadata `169.254.169.254`) for both IPv4 and
IPv6. Interval/timeout are bounded by `MONITOR_*` env limits, and each project
is capped at `MONITOR_MAX_PER_PROJECT` monitors. `MONITOR_ALLOW_PRIVATE_TARGETS=true`
(dev/test only; rejected in production) relaxes the IP-range checks for local testing.

### Incidents (`/organizations/:orgId/incidents`)

- `GET .../incidents` — list incidents in the org (members; paginated).
  Optional filters: `?status=open|acknowledged|investigating|resolved`,
  `?monitorId=<publicId>`, `?projectId=<publicId>`.
- `GET .../incidents/:incidentId` — detail plus timeline events.

Incidents are opened automatically by the check pipeline after
`INCIDENT_FAILURE_THRESHOLD` consecutive non-success results and resolved after
`INCIDENT_RECOVERY_THRESHOLD` consecutive successes. Duplicate open rows are
prevented by the UNIQUE `(organization_id, dedupe_key, status)` constraint; on
resolve the dedupe key is rotated with a timestamp suffix so a future outage on
the same monitor opens a fresh incident without colliding with historical
resolved rows.

### Secrets (`/organizations/:orgId/secrets`) — Phase 15

- `GET .../secrets` — list name + metadata (values never returned).
- `POST .../secrets` — create (admin+). Body: `name` (UPPER_SNAKE_CASE), `value`,
  optional `description`.
- `GET .../secrets/:secretId` — metadata only.
- `PATCH .../secrets/:secretId` — rotate value / update description (admin+).
- `DELETE .../secrets/:secretId` — delete (admin+, 204).

Secrets are encrypted at rest with AES-256-GCM using `SECRETS_ENCRYPTION_KEY`
(generate with `openssl rand -hex 32`). The API never returns plaintext values
on any response. Decryption happens exclusively inside the worker, inline when
a check fires. Reference them in a monitor's headers or body as
`${{secrets.NAME}}` — the checker substitutes the value just before sending.

### Notification channels (`/organizations/:orgId/notification-channels`)

Three types are supported (Phase 16):

- `email` — `config: { to }`. Recipient is redacted on read.
- `slack` — `config: { webhookUrl }`. Must be https. The URL is redacted
  on read.
- `webhook` — `config: { url, hmacSecret?, hmacHeader? }`. Generic HTTP POST
  of the incident payload. When `hmacSecret` is set (≥16 chars), each
  outbound request includes `X-PulseGuard-Signature: sha256=<hex>` where
  `<hex>` is the HMAC-SHA256 of the request body. Secret is never returned
  on read (API echoes `{ hmacConfigured: true }` instead).

Endpoints:

- `GET .../notification-channels` — list channels (paginated).
- `POST .../notification-channels` — create (admin+). Body: `name`, `type`,
  `config` (type-specific), optional `enabled`.
- `GET .../notification-channels/:channelId` — get one.
- `PATCH .../notification-channels/:channelId` — update (admin+). When
  changing config, include `type` so validation can pick the right schema.
- `DELETE .../notification-channels/:channelId` — delete (admin+, 204).

### Bulk monitor operations (Phase 16)

- `POST .../projects/:projectId/monitors/bulk` — pause, resume, or delete up
  to 200 monitors in one request (engineer+). Body:
  `{ action: 'pause'|'resume'|'delete', monitorIds: [publicId, …] }`.
  Returns `{ succeeded, failed, counts }` — unknown ids become `failed`
  entries rather than aborting the batch.

### Bulk import (Phase 16)

- `POST .../projects/:projectId/imports/preview` (engineer+) — parse a cURL
  command, OpenAPI 3 spec, or Postman v2.1 collection and return monitor
  candidates. Body: `{ source: 'curl'|'openapi'|'postman', content, baseUrl? }`.
  Returns `{ info, candidates, warnings, secretCandidates }`. No DB writes.
- `POST .../projects/:projectId/imports/commit` (engineer+) — bulk-create the
  candidates. Body: `{ candidates: [...] }`. Respects
  `MONITOR_MAX_PER_PROJECT` and reports per-candidate pass/fail.

The cURL parser handles bash / cmd (`^`) / PowerShell (` ` `) line
continuations, `-X/-H/-u/--json/--data-urlencode`, and infers POST when a body
is present. The OpenAPI parser walks `paths`, fills path params from
example/default/enum, and inlines first-match `application/json` request-body
examples. Postman parses v2.1 collections, substitutes `{{var}}` from
collection variables + caller overrides, and surfaces unresolved `{{var}}` as
`secretCandidates` for post-import secret storage.

### Maintenance windows (Phase 16)

- `GET /organizations/:orgId/maintenance-windows` — paginated list (members).
- `POST /organizations/:orgId/maintenance-windows` — create (engineer+). Body:
  `{ reason, startAt, endAt, projectId?, monitorId? }`. Scope is OR-based:
  monitor-scope > project-scope > org-wide (any match suppresses).
- `GET /organizations/:orgId/maintenance-windows/:windowId` — one.
- `PATCH /organizations/:orgId/maintenance-windows/:windowId` — update reason /
  times (engineer+). Scope is immutable post-creation.
- `DELETE /organizations/:orgId/maintenance-windows/:windowId` — delete
  (engineer+, 204).

During an active window:

- Incident **open** is suppressed (`evaluateAfterCheck` checks
  `isMonitorSuppressed` inside its transaction).
- Notification **dispatch** is suppressed (deliveries are marked `cancelled`
  with `last_error = 'maintenance window active'`).
- Already-open incidents still **resolve** normally when the monitor recovers.

### CSV exports (Phase 16)

- `GET .../projects/:projectId/exports/check-history.csv` — streams check
  history for the project (RFC 4180 quoting, ISO-8601 dates, 50,000-row cap).
- `GET .../projects/:projectId/exports/incidents.csv` — streams incidents for
  the project.

Both require authentication and return `Content-Disposition: attachment`.

### Flows (Phase 17)

A **flow** is a multi-step monitored sequence (e.g. login → extract token →
protected call). Each step owns a method / URL / headers / body / optional
pre-request script / extract rules / assertions. Values extracted from one
step feed later steps via templates.

Endpoints (`/organizations/:orgId/projects/:projectId/flows`):

- `GET` — list flows (members; paginated; `?status=` filter).
- `POST` — create (engineer+). Body: `{ name, intervalSeconds, timeoutMs, steps[] }`
  where each step is `{ name, method, url, requestHeaders?, requestBody?,
  expectedStatusMin, expectedStatusMax, preScript?, extractVars?, assertions? }`.
- `GET /:flowId` — flow with its ordered steps + each step's assertions.
- `PATCH /:flowId` — update (engineer+). Passing `steps` replaces all steps
  wholesale (step identities are not exposed; wholesale replace stays cheap
  with the 25-step cap).
- `POST /:flowId/pause` / `resume` / `run` — engineer+. `run` enqueues an
  on-demand flow run (shares the monitor check queue, routed by job name).
- `DELETE /:flowId` — engineer+, 204.
- `GET /:flowId/checks` — paginated run history with per-step result details.

**Templates** usable in URLs / headers / bodies:
- `${{ secrets.NAME }}` — resolved from the Phase 15 secrets vault.
- `${{ steps.<nameOrOrder>.<var> }}` — from a previous step's extraction.
- `${{ vars.<name> }}` — from vars set by a pre-request script.

**Variable extraction** (`extractVars` on a step):
```json
{
  "token": { "source": "body", "path": "$.data.token" },
  "traceId": { "source": "header", "path": "x-trace-id", "tainted": false }
}
```
JSON path supports dotted + `[N]` array indexes. Header lookups are
case-insensitive. Setting `tainted: true` marks the extracted value as a
secret for taint tracking.

**Pre-request scripts** run in a sandbox with these layered defenses:
- Fresh V8 context exposes only `JSON / Math / Date / Error / Promise`,
  `console` (captured), `vars`, `secrets`, `crypto`, `uid`, `time`, `request`.
- No `require`, `process`, `global`, `Buffer`, `fetch`, `XMLHttpRequest`,
  `setTimeout`.
- Node `worker_threads` with
  `resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 8,
  codeRangeSizeMb: 16 }` — bad scripts crash only their own worker.
- 5s wall-clock enforced by parent `worker.terminate()` and
  `vm.runInContext({ timeout })` inside.

Script API surface:
- `vars.get(name)` / `vars.set(name, value)` / `vars.has(name)`
- `secrets.get("NAME")` — read by exact name; no listing; usage taints the
  var-write origin.
- `crypto.hmacSha256(key, data)` / `hmacSha512` / `sha256` / `sha512`
- `crypto.jws.sign(payload, { alg, key, kid?, typ? })` — HS256/384/512,
  RS256/384/512, ES256.
- `crypto.jwe.encrypt(payload, { alg, enc, publicKey, kid? })` — alg ∈
  `RSA-OAEP | RSA-OAEP-256`, enc = `A256GCM`.
- `crypto.base64Encode / base64UrlEncode / base64Decode / randomBytes(n)`
- `uid.ulid()`, `uid.uuid()`, `uid.idempotencyKey("name")` (stable per flow run)
- `time.now()`, `time.iso()`, `time.epochSeconds()`
- `request.method / url / headers / body` — mutable before send.

**Taint tracking**: a `secrets.get` call tags every `vars.set` in that script
with the current request's origin host. Later steps whose URL host differs
AND whose payload embeds `${{ vars.<name> }}` for a tainted var are refused
with an `error` status before the request fires. This prevents a hostile
script from exfiltrating a secret via a cross-origin call.

**Flow incidents** use the same 3-fail / 2-recover threshold model as
monitors but with a `flow:{id}:down` dedupe key. Maintenance windows apply:
a monitor- or project-scoped window suppresses flow incident creation in
scope.

### Members, invites, API keys, audit log (Phase 18)

**Member management** (`/organizations/:orgId/members`):

- `GET /members` — list members + pending invites.
- `POST /members/invites` (admin+) — body `{ email, role }`. Returns the
  raw invite token exactly once; a production deployment would email the
  acceptance link, this response is the stub so the UI can render a
  copyable link.
- `DELETE /members/invites/:inviteId` (admin+) — cancel.
- `PATCH /members/:userId` (admin+) — `{ role }`. Owner-affecting changes
  need owner privilege. Last-owner protection refuses demotion or removal
  if it would leave the org without an owner.
- `DELETE /members/:userId` (admin+).

**Accept invite** (`POST /auth/accept-invite`, unauthenticated): body
`{ token, password?, fullName? }`. If the invited email has no account yet,
password + fullName are required. Expired tokens (72h TTL) reject with
`INVITE_EXPIRED`.

**API keys** (`/organizations/:orgId/api-keys`, admin-only):

- `POST /api-keys` — body `{ name, scopes, expiresAt? }`. Returns
  `{ apiKey: { ..., token } }` where `token = pg_<base64url>`. The raw
  token is SHA-256 hashed at rest; it is **never** returned by any
  subsequent endpoint. Scopes are any combination of `read`,
  `monitors:write`, `admin`.
- `GET /api-keys` — list non-revoked keys (metadata + scopes only).
- `DELETE /api-keys/:keyId` — revoke.

**Using an API key**: present `Authorization: ApiKey <token>` on any
`/organizations/:orgId/...` endpoint. The middleware resolves the key,
verifies it's scoped to the `:orgId` in the path (404 otherwise), and
attaches a synthetic membership whose role is derived from the highest
scope:

| Scope | Effective role |
| --- | --- |
| `read` | viewer |
| `monitors:write` | engineer |
| `admin` | admin |

Secrets are never readable via any API endpoint — the `secrets.service`
returns metadata only. `GET /users/me` is blocked for API keys with 403
`API_KEY_FORBIDDEN` (no user-level concept for a machine token). Organization
deletion is not implemented, so an `admin`-scoped key cannot nuke the org.

**Audit log** (`GET /organizations/:orgId/audit`, admin+): every
state-changing action produces a row with actor, resource, action, IP
(packed VARBINARY(16) — IPv4 + IPv6), User-Agent, and structured metadata.
Supported filters: `actorUserId`, `resourceType`, `action`, `since`. Secret
values, HMAC keys, and raw API key tokens are never recorded in audit
metadata — verified by a dedicated test.

## Alerts & notifications

When `NOTIFICATIONS_ENABLED=true`, incident state changes (open / resolve)
enqueue `notification_deliveries` rows — one per active email channel in the
org, dedup'd on the UNIQUE `dedupe_key = incident:{id}:{event}:channel:{id}`.
The worker process runs a dispatcher loop that claims queued rows via
`SELECT ... FOR UPDATE SKIP LOCKED`, sends through the configured provider, and
records the outcome:

- Success → `status='sent'`, `sent_at` recorded.
- Failure → attempt count incremented, `next_attempt_at` pushed with
  exponential backoff (`NOTIFICATION_BACKOFF_MS × 2^(attempt-1)`); once
  `NOTIFICATION_MAX_ATTEMPTS` is reached the row is marked `status='failed'`
  with a truncated `last_error`.

The email provider is pluggable:

- `EMAIL_PROVIDER=log` (default): writes intent to logs, never sends. Great for
  local dev.
- `EMAIL_PROVIDER=smtp`: uses **nodemailer** with the `SMTP_*` settings.
  Nodemailer is loaded lazily so it is only required when SMTP is actually
  enabled.

Log discipline: recipient emails are redacted (`x***@domain`) in logs, and SMTP
credentials and provider response bodies are never logged.

```bash
QUEUE_ENABLED=true NOTIFICATIONS_ENABLED=true npm run worker
```

### Authorization model

Access is enforced server-side at the query boundary. Membership is resolved
from the `:orgId` path param via `requireOrgMembership` (non-members receive
**404**, so org existence is not leaked). Role-gated actions use
`requireOrgRole` with the hierarchy `viewer < engineer < admin < owner`
(insufficient role receives **403**). Projects are always queried constrained
to the caller's organization, so cross-tenant ids resolve to "not found".

## Scripts

| Script                      | Purpose                                            |
| --------------------------- | -------------------------------------------------- |
| `npm start`                 | Start the API server.                              |
| `npm run dev`               | Start the API with auto-reload.                    |
| `npm run worker`            | Start the worker process.                          |
| `npm run db:migrate`        | Apply all pending database migrations.             |
| `npm run db:rollback`       | Roll back the most recent migration.               |
| `npm run db:reset`          | Roll back all migrations, then re-apply.           |
| `npm run db:status`         | Show applied/pending migrations.                   |
| `npm run db:seed`           | Insert local development seed data.                |
| `npm run maintenance:prune` | Retention pruning (checks + tokens + deliveries).  |
| `npm test`                  | Run the Jest test suite (2-pass; SSRF + main).     |
| `npm run lint`              | Lint with ESLint.                                  |
| `npm run lint:fix`          | Lint and auto-fix.                                 |
| `npm run format`            | Format with Prettier.                              |
| `npm run format:check`      | Check formatting without writing.                  |

## Configuration

All configuration comes from environment variables, validated at startup with
Zod (`apps/api/src/config/env.js`). Invalid configuration causes the process to
exit with a clear message. See [`.env.example`](./.env.example) for the full
list, and [`.env.prod.example`](./.env.prod.example) for production-ready
defaults.

Security notes:

- Secrets live in `.env` (git-ignored), never in source control.
- An empty `DB_PASSWORD` is allowed for local development only; production
  requires a real secret.
- CORS allows only the origins listed in `CORS_ORIGINS`.

## Database

MySQL 8 accessed via `mysql2/promise` with a connection pool and
**parameterized SQL only** (no ORM). The pool and lifecycle helpers live in
`apps/api/src/db/index.js`, which exports `db` (the pool), `connectDB()`,
`disconnectDB()`, and `withTransaction()`. Timestamps are stored and interpreted
in UTC.

The API verifies the database is reachable at startup and closes the pool
during graceful shutdown. `GET /api/v1/health/ready` reports database health
(503 when unavailable).

### Migrations

Migrations are plain SQL files in `database/migrations/` named `NNN_name.sql`,
each with `-- @UP` and `-- @DOWN` sections. A dependency-free runner
(`database/migrate.js`) tracks applied migrations in a `schema_migrations`
table, so `db:migrate` is idempotent.

```bash
# Ensure the database exists (local Docker MySQL does this via MYSQL_DATABASE)
npm run db:migrate     # apply pending migrations
npm run db:status      # list applied/pending
npm run db:rollback    # roll back the most recent migration
npm run db:reset       # roll back everything, then re-apply from scratch
npm run db:seed        # insert local dev seed data (non-production only)
```

### Schema

The baseline schema is owned by `pulseguard_schema.sql` and applied via
`database/migrations/001_initial_schema.sql`. Uses an **organization → project
→ monitor** ownership hierarchy. Tables:

- Identity & tenancy: `organizations`, `users`, `organization_members`,
  `refresh_tokens`, `projects`, `api_keys`.
- Monitoring: `monitors`, `monitor_check_results`, `alert_rules`.
- Incidents & alerting: `incidents`, `incident_events`, `notification_channels`,
  `notification_deliveries`.
- Ingestion & ops (present in schema; not implemented in MVP scope):
  `telemetry_events`, `application_logs`, `ai_analyses`, `audit_logs`,
  `outbox_events`.

Migration `002_fk_and_index_refinements.sql` layers explicit `ON DELETE`
behavior onto the ownership foreign keys without modifying
`pulseguard_schema.sql`.

Identifiers: rows use auto-increment `id` for internal FKs and an opaque
`public_id` (CHAR(26), ULID-shaped) for external references. Timestamps are
`DATETIME(3)` in UTC.

### Retention

`monitor_check_results` (and the ingestion tables when turned on) are expected
to be high-volume. Run `npm run maintenance:prune` on a schedule to trim beyond
the configured retention windows (see env vars above).

## Worker & check pipeline

Checks run asynchronously through a BullMQ queue backed by Redis. Enable it
with `QUEUE_ENABLED=true` and run the worker alongside the API:

```bash
docker compose up -d      # start Redis (and MySQL)
QUEUE_ENABLED=true npm run worker
```

Flow: an enqueue (`POST .../monitors/:id/run`, or the scheduler) adds a job
with a generated `checkId` used as the BullMQ `jobId` for idempotency. The
worker loads the monitor, runs the SSRF-safe checker, and persists a row to
`monitor_check_results`.

The **HTTP checker** (`apps/worker/src/services/httpChecker.js`) defends
against SSRF at connection time, not just on the URL string:

- `http`/`https` only; no credentials in the URL.
- IP-literal targets are checked before connecting; hostnames are validated by
  a custom `dns.lookup` hook that rejects any resolved address in a blocked
  range (defends against DNS rebinding).
- Redirects are followed manually up to `CHECK_MAX_REDIRECTS`, and every hop
  is revalidated.
- Strict per-monitor timeout, a response-size cap (`CHECK_MAX_RESPONSE_BYTES`),
  and no forwarding of internal/authorization headers.

Reliability: jobs retry with bounded exponential backoff (`CHECK_JOB_ATTEMPTS`,
`CHECK_JOB_BACKOFF_MS`); result inserts are idempotent on the unique
`check_id`, so retried or duplicated jobs never create duplicate rows. The
worker drains active jobs on `SIGTERM`/`SIGINT` before exiting.

### Scheduler

When `SCHEDULER_ENABLED=true`, the worker process also runs a scheduler loop
that ticks every `SCHEDULER_TICK_MS` and enqueues checks for monitors whose
`next_run_at` is due. Claiming is atomic via
`SELECT ... FOR UPDATE SKIP LOCKED`, so multiple worker processes can run
schedulers safely — each row is claimed by exactly one. Each claim advances
that monitor's `next_run_at` by its own `interval_seconds`.

Lifecycle: creating a monitor sets `next_run_at=now` so it runs promptly.
Pausing or disabling clears `next_run_at`; resuming re-arms it to now. Changing
the interval on an active monitor re-anchors `next_run_at` so the new cadence
takes effect immediately. Because the DB is the sole source of truth (no
in-memory schedules), restarting the worker cleanly reconciles without
duplicate scheduling.

```bash
QUEUE_ENABLED=true SCHEDULER_ENABLED=true npm run worker
```

Testing note: the suite runs in two passes (`npm test`) — one with private
targets disabled to prove SSRF blocking, and the main pass with
`MONITOR_ALLOW_PRIVATE_TARGETS=true` so local-server checker tests can reach
`127.0.0.1`.

## Project structure

```text
backend/
├── apps/
│   ├── api/src/
│   │   ├── app.js            Express app factory (middleware + routes, no listener)
│   │   ├── server.js         HTTP server entry point + graceful shutdown
│   │   ├── config/env.js     Zod-validated environment configuration
│   │   ├── middleware/       requestId, httpLogger, notFound, errorHandler, authenticate, …
│   │   ├── modules/          auth, users, organizations, projects, monitors, metrics,
│   │   │                     incidents, notifications, health, authz, docs, scheduler, …
│   │   ├── utils/            logger, ApiError, ids, ssrf, pagination, slug, asyncHandler
│   │   ├── db/index.js       mysql2 pool + connectDB/disconnectDB/withTransaction
│   │   ├── redis/            ioredis connection + ping/disconnect
│   │   ├── queues/           BullMQ check queue + enqueueCheck
│   │   └── docs/openapi.yaml API contract (served at GET /api/v1/openapi.yaml)
│   └── worker/src/
│       ├── worker.js         BullMQ Worker entry + graceful shutdown
│       ├── scheduler.js      periodic tick loop (behind SCHEDULER_ENABLED)
│       ├── notificationDispatcher.js
│       ├── processors/       checkProcessor (load monitor, check, persist)
│       └── services/         httpChecker (SSRF-safe), resultStore (persistence)
├── database/
│   ├── migrate.js            dependency-free SQL migration runner
│   ├── seed.js               local development seed data
│   └── migrations/           versioned NNN_name.sql migrations
├── scripts/
│   └── prune.js              retention CLI
├── tests/                    Jest + Supertest tests
├── docs/                     OPERATIONS, SECURITY_REVIEW, Postman collection
├── .github/workflows/        backend-ci.yml, backend-deploy.yml
├── Dockerfile                multi-stage (one image, two commands: API or worker)
├── docker-compose.yml        local MySQL + Redis
├── docker-compose.prod.yml   reference production topology
├── pulseguard_schema.sql     owner-authored baseline schema
├── package.json
└── README.md
```
