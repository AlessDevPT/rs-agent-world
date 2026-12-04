# AgentWorld — API Specification

> Revision 1 (2026-10-31). Base path `/v1`. All bodies JSON, UTF-8. All timestamps
> RFC 3339 with explicit offset. FastAPI generates the machine-readable OpenAPI document
> at `/openapi.json`; this file was the spec the first implementation was written
> against.

> [!IMPORTANT]
> **Partly superseded (2026-11-17). `/openapi.json` is the contract now.** The
> conventions (§2), identity, workspaces, projects, API keys, the ingest plane
> (§4), problem details, rate limits and health all describe what is served. The
> rest has diverged:
>
> **Documented here, never built:** `GET /v1/self`, `POST /v1/self/tasks/claim`,
> `GET /v1/self/commands`, `POST /v1/self/commands/{id}/ack`,
> `POST /v1/agents/{id}/commands`, `POST /v1/agents/{id}/maintenance`, every
> `/v1/tasks/*` and `/v1/projects/{id}/tasks` route, the event, log, metric and
> export reads, `GET /v1/projects/{id}/overview`, the `/world` routes, the
> integration and webhook routes, `POST /v1/hooks/{integration_id}`,
> `GET /v1/adapters`, and the §6 Realtime *frames* - `task.updated`, `tasks`, `runs` and
> `world.updated` are not served and the taxonomy moved on.
>
> **Two corrections to this list, both 2026-12-04.** A WebSocket and a `ws-ticket` have
> been served since 2026-11-26 - `POST /v1/projects/{id}/ws-ticket` and
> `GET /v1/ws/projects/{project_id}` - so "there is no WebSocket", which this banner
> used to say of the whole of §6, was wrong from that day; what is superseded is the
> frame list, and the served contract is `api/ws/frames.py`. And two `/world` routes are
> now built, and §3.9 rather than §6 is where this document describes them:
> `GET /v1/projects/{id}/world` and `POST /v1/projects/{id}/world/autolayout`, at the
> paths and the roles §3.9's table gives (viewer+ and member+), on 2026-12-01 and
> 2026-12-02. **The bodies differ**: `world_placements`, keyed on `agent_id`, became four
> tables keyed on `(project_id, node_kind, node_id)`, so the response is node-shaped
> rather than agent-shaped and §3.9's `PUT …/world/placements/{agent_id}` is superseded
> by `PUT …/world/nodes/{kind}/{node_id}`, which is not built. `01-DOMAIN-AND-PROTOCOL.md`
> §10 is the live schema.
>
> **Served, and not documented here:** workflows, versions, drafts, `validate`,
> `publish` and `restore` (14 routes); executions - run, list, read, cancel;
> the dispatch review queue (`GET .../dispatches`, `POST .../dispatches/{id}/resolve`);
> credentials (create, rotate, revoke, delete); model profiles; connections;
> `POST .../agents/{id}/test`, `POST .../agents/{id}/restore`, an agent's runs,
> status history and executions; `GET /v1/projects/{id}/runs`;
> `DELETE /v1/api-keys/{id}`.
>
> **One shape difference worth knowing:** agents are addressed under their project
> (`/v1/projects/{project_id}/agents/{agent_id}`), not by id alone as §3 has it.
>
> The endpoints as built are in
> [`proposals/2026-11-ecosystem-builder/03-API-AND-FRONTEND.md`](proposals/2026-11-ecosystem-builder/03-API-AND-FRONTEND.md);
> overall status is in [`STATUS.md`](STATUS.md).

## 1. Planes

| Plane | Prefix | Credential | Audience |
|-------|--------|-----------|----------|
| Control | `/v1/workspaces`, `/v1/projects`, `/v1/agents`, `/v1/tasks`, `/v1/api-keys`, `/v1/events`, `/v1/logs`, `/v1/world`, `/v1/integrations`, `/v1/webhooks` | `Authorization: Bearer <supabase-jwt>` | The web app, a human operator, CI |
| Ingest | `/v1/ingest/*`, `/v1/self/*` | `X-AgentWorld-Key: aw_live_...` | Monitored agents |
| Adapter inbound | `/v1/hooks/{integration_id}` | Adapter-defined (usually HMAC header) | Third-party systems |
| Realtime | `/v1/ws/projects/{project_id}` | Short-lived WS ticket | The web app |

A control-plane token is rejected on `/v1/ingest/*` and vice versa — not downgraded,
rejected with `401`. Mixing the planes is the single most likely source of a privilege
bug, so the dependency that resolves a principal can only ever produce one of the two
types.

## 2. Conventions

**Errors** — RFC 9457 problem details, always this shape:

```json
{
  "type": "https://docs.agentworld.dev/errors/validation_failed",
  "title": "Validation failed",
  "status": 422,
  "detail": "events[2].occurred_at is in the future by more than 300s",
  "instance": "req_01JBQ8T4K9",
  "errors": [{ "pointer": "/events/2/occurred_at", "code": "future_timestamp" }]
}
```

| Status | Meaning in AgentWorld |
|--------|----------------------|
| 400 | Malformed request |
| 401 | Missing/invalid credential, or wrong plane |
| 403 | Authenticated but the role forbids the action |
| 404 | Not found **or** not visible to this tenant (deliberately indistinguishable) |
| 409 | Conflict (slug taken, task already terminal, optimistic-concurrency mismatch, or a database uniqueness race) |
| 422 | Semantic validation failure |
| 429 | Rate limited; `Retry-After` and `X-RateLimit-*` headers set |
| 503 | Dependency unavailable; safe to retry with backoff |

A 409 is either the application's own check refusing the request, or PostgreSQL
refusing the loser of a race on a unique, exclusion or immutability constraint -
the second kind is safe to retry. Neither names a table, column or constraint in
`detail`. A 409 says the transaction that raised it was rolled back whole; it does
not say that a request made of several transactions left nothing behind.

**Pagination** — cursor-based everywhere. `?limit=50&cursor=<opaque>`:

```json
{ "data": [], "page": { "next_cursor": "ev_01JBQ...", "has_more": true } }
```

Offset pagination is not offered: the event stream moves while you page it.

**Idempotency** — mutating control-plane calls accept `Idempotency-Key`. Ingest uses
`dedup_key` inside each event instead, so a batch retry is exact per event rather than
per request.

**Versioning** — the path carries the major version. Additive changes (new fields, new
event types, new enum members) ship without a version bump, and clients must tolerate
them; that tolerance is part of the protocol contract, stated in section 5.

**Request tracing** — every response carries `X-Request-Id`, echoed into logs, the
`audit_log` row and the problem-details `instance`.

## 3. Control plane

### 3.1 Identity

| Method | Path | Notes |
|--------|------|-------|
| `GET` | `/v1/me` | Current user, workspace memberships and roles. Upserts the `users` mirror row on first call. |
| `PATCH` | `/v1/me` | `display_name`, `avatar_url`. |

Registration and login happen in Supabase Auth, client-side. AgentWorld never sees a
password. The first authenticated `GET /v1/me` is what materialises the user and, if they
have no workspace, returns `"needs_onboarding": true`.

### 3.2 Workspaces

| Method | Path | Role | Notes |
|--------|------|------|-------|
| `GET` | `/v1/workspaces` | any member | |
| `POST` | `/v1/workspaces` | authenticated | Creator becomes `owner`. |
| `GET` | `/v1/workspaces/{id}` | viewer+ | |
| `PATCH` | `/v1/workspaces/{id}` | admin+ | |
| `DELETE` | `/v1/workspaces/{id}` | owner | Soft delete; a 7-day grace period before purge. |
| `GET` | `/v1/workspaces/{id}/members` | viewer+ | |
| `POST` | `/v1/workspaces/{id}/members` | admin+ | Add by email. See the limitation below. |
| `PATCH` | `/v1/workspaces/{id}/members/{user_id}` | admin+ | Change role. Owner cannot be demoted by an admin. |
| `DELETE` | `/v1/workspaces/{id}/members/{user_id}` | admin+, or self | |

Role capabilities:

| Action | viewer | member | admin | owner |
|--------|--------|--------|-------|-------|
| Read everything in the workspace | yes | yes | yes | yes |
| Create/update projects, agents, tasks | — | yes | yes | yes |
| Cancel tasks, silence agents | — | yes | yes | yes |
| Manage API keys, credentials, integrations, webhooks | — | — | yes | yes |
| Manage members | — | — | yes | yes |
| Delete workspace, transfer ownership | — | — | — | yes |

Three rules are about the state of a workspace rather than about roles, so they are not in
the table:

- An admin may not demote the owner. They are told to ask for a transfer.
- Promoting someone to owner **is** a transfer: the acting owner steps down in the same
  transaction, because a partial unique index permits exactly one owner per workspace.
- The owner cannot leave or be removed. A workspace with no owner could never be deleted
  by anyone, which would make it permanent by accident.

Nobody may grant a role that outranks their own, which would otherwise be privilege
escalation by proxy. Removing *yourself* needs no role at all: a viewer can leave without
an admin's help.

**Limitation — adding a member requires them to have signed up.** `POST .../members` adds
an existing user by email and returns `404` for an address with no account. Inviting
someone who has not yet signed up needs a pending-invitation table and an email path, and
AgentWorld has neither yet; an invitation row nobody can receive would be worse than an
honest 404. Tracked in `docs/05-ROADMAP.md`.

### 3.3 Projects

| Method | Path | Role |
|--------|------|------|
| `GET` | `/v1/workspaces/{ws}/projects` | viewer+ |
| `POST` | `/v1/workspaces/{ws}/projects` | member+ |
| `GET` | `/v1/projects/{id}` | viewer+ |
| `PATCH` | `/v1/projects/{id}` | member+ |
| `DELETE` | `/v1/projects/{id}` | admin+ |
| `GET` | `/v1/projects/{id}/overview` | viewer+ |

`GET /v1/projects/{id}/overview` is the dashboard's single call:

```json
{
  "project": { "id": "...", "name": "Support Automation", "slug": "support" },
  "agent_counts": { "working": 3, "idle": 2, "blocked": 1, "error": 0, "offline": 1 },
  "task_counts": { "pending": 12, "running": 3, "completed_24h": 184, "failed_24h": 6 },
  "throughput_24h": [{ "hour": "2026-10-31T08:00:00Z", "completed": 9, "failed": 1 }],
  "recent_events": [],
  "cursor": 448912
}
```

### 3.4 Agents

| Method | Path | Role | Notes |
|--------|------|------|-------|
| `GET` | `/v1/projects/{id}/agents` | viewer+ | Filters: `status`, `kind`, `label.<k>=<v>`, `q`. |
| `POST` | `/v1/projects/{id}/agents` | member+ | Pre-register an agent before it first connects. Idempotent on `agent_key`. |
| `GET` | `/v1/agents/{id}` | viewer+ | |
| `PATCH` | `/v1/agents/{id}` | member+ | `display_name`, `kind`, `labels`, `heartbeat_ttl_seconds`. **Not** `status`. |
| `POST` | `/v1/agents/{id}/maintenance` | member+ | `{"enabled": true, "reason": "deploy"}` — mutes alerts and the island's error glow. |
| `POST` | `/v1/projects/{id}/agents/{agent_id}/test` | member+ | `{"input": "..."}` → `202` and the execution. A real run: it spends money and appears in `GET /executions`. Read the answer from `output` on the execution. |
| `DELETE` | `/v1/agents/{id}` | admin+ | Archive. History is retained. |
| `GET` | `/v1/agents/{id}/status-history` | viewer+ | |
| `GET` | `/v1/agents/{id}/runs` | viewer+ | |
| `POST` | `/v1/agents/{id}/commands` | member+ | See below. |

Agent representation:

```json
{
  "id": "a7f1...",
  "project_id": "p01...",
  "agent_key": "etl-worker-eu-1",
  "display_name": "ETL Worker (EU)",
  "kind": "etl",
  "status": "working",
  "status_reason": null,
  "runtime": { "language": "python", "framework": "langgraph", "provider": "anthropic" },
  "capabilities": ["task.claim", "command.cancel", "command.pause"],
  "labels": { "region": "eu-west-1" },
  "current_task": { "id": "t9...", "title": "Reconcile invoices", "progress_percent": 45 },
  "last_heartbeat_at": "2026-10-31T09:14:02Z",
  "heartbeat_ttl_seconds": 60,
  "registered_at": "2026-09-02T11:00:00Z"
}
```

**Commands** (`POST /v1/agents/{id}/commands`) are how management works without a
persistent connection into the customer's network. A command is recorded, surfaced to the
agent on its next `GET /v1/self/commands` poll (or over its SDK's long-poll), and
acknowledged with an event:

```json
{ "type": "pause", "reason": "cost control", "params": {} }
```

`type` is one of `pause`, `resume`, `cancel_task`, `reload_config`, `drain`, or an
adapter-declared custom type. An agent advertises what it honours in `capabilities`; the
API rejects a command the agent has not advertised with `422` rather than letting the
operator believe something happened. This is the honest version of "management": the
platform cannot force a third-party process to obey, so it never pretends the command
succeeded until the agent says so.

### 3.5 Tasks

| Method | Path | Role | Notes |
|--------|------|------|-------|
| `GET` | `/v1/projects/{id}/tasks` | viewer+ | Filters: `status`, `assigned_agent_id`, `priority`, `label.*`, `created_after`. |
| `POST` | `/v1/projects/{id}/tasks` | member+ | Create work for agents to claim. |
| `GET` | `/v1/tasks/{id}` | viewer+ | Includes runs and the task's event timeline. |
| `PATCH` | `/v1/tasks/{id}` | member+ | `title`, `description`, `priority`, `deadline_at`, `labels`, `assigned_agent_id`. Status is never set here. |
| `POST` | `/v1/tasks/{id}/cancel` | member+ | Sets `cancelled`, queues a `cancel_task` command for the assignee. |
| `POST` | `/v1/tasks/{id}/retry` | member+ | Clones into a new `pending` task linked via `labels.retry_of`. |
| `GET` | `/v1/tasks/{id}/events` | viewer+ | |

Create:

```json
{
  "task_ref": "ticket-8812",
  "title": "Reconcile October invoices",
  "description": "Pull from S3, match against ledger, flag deltas over 1%.",
  "priority": "high",
  "assigned_agent_id": null,
  "input": { "bucket": "finance-exports", "month": "2026-10" },
  "max_attempts": 3,
  "deadline_at": "2026-11-01T00:00:00Z",
  "labels": { "team": "finance" }
}
```

Task status is only ever changed by a reducer (from an ingested event) or by an explicit
operator action (`cancel`). There is no third path, which is why a task's history always
explains its current state.

### 3.6 Events, logs, metrics (read)

| Method | Path | Notes |
|--------|------|-------|
| `GET` | `/v1/projects/{id}/events` | `type`, `severity_min`, `agent_id`, `task_id`, `since`, `until`, `cursor`. Descending by default; `order=asc` for replay. |
| `GET` | `/v1/projects/{id}/logs` | Adds `q` full-text search. |
| `GET` | `/v1/projects/{id}/metrics` | `name`, `agent_id`, `bucket=hour|day`, `since`, `until`. Served from the rollup. |
| `GET` | `/v1/projects/{id}/events/export` | NDJSON stream, `since`/`until`, admin+. |

### 3.7 API keys

| Method | Path | Role |
|--------|------|------|
| `GET` | `/v1/workspaces/{ws}/api-keys` | admin+ |
| `POST` | `/v1/workspaces/{ws}/api-keys` | admin+ |
| `POST` | `/v1/api-keys/{id}/revoke` | admin+ |
| `DELETE` | `/v1/api-keys/{id}` | admin+ |

```jsonc
// POST request
{ "name": "EU workers", "project_id": "p01...", "scope": "ingest",
  "agent_key_allowlist": ["etl-worker-eu-*"], "rate_limit_rps": 100,
  "expires_at": "2027-10-31T00:00:00Z" }

// 201 response — `key` appears exactly once, in this response, ever
{ "id": "k_7f...", "prefix": "aw_live_8f2c1a3d5e70",
  "key": "aw_live_8f2c1a3d5e70.s3cr3t-half-shown-once",
  "name": "EU workers", "scope": "ingest", "created_at": "..." }
```

**The format** is `aw_<env>_<random>.<secret>`. The prefix before the `.` is public,
stored in clear, shown in the UI and the handle you revoke by; the secret after it is
Argon2id-hashed with a pepper and is not recoverable from the server. The secret is
URL-safe base64 and so contains no `.`, which makes the first `.` unambiguously the
separator.

**Scopes.** `ingest` must be pinned to a project — an unpinned ingest key could emit
events into every project in the workspace, which is the blast radius the scope exists to
limit. `control` needs no project. `full` satisfies both; the two narrow scopes do not
satisfy each other. No key of any scope may perform control-plane *management*: a key that
can mint keys turns one leak into permanent access.

**The `agent_key_allowlist`** supports a single trailing `*` and nothing else. A pattern
with a `*` elsewhere is rejected at mint time rather than treated as a literal: an
allowlist that looks like a wildcard and behaves like a literal appears to permit a family
of agents while permitting none, which is the worst failure mode a security control can
have. `null` means any agent in the pinned project; `["*"]` means the same thing
explicitly.

**The environment label is enforced.** A key minted against a deployed environment says
`live`, anything else says `test`, and a key whose label does not match the server it is
presented to is refused. A development key pasted into production fails loudly instead of
quietly working.

**Every rejection is the same rejection.** Wrong secret, unknown prefix, malformed,
revoked, expired, wrong environment and wrong plane all return one `401` with one message;
which it was goes to the server log. The checks are also ordered so that holding a valid
secret is a precondition for learning anything at all — including whether a key was once
real. An unknown prefix still pays for one Argon2id verification against a dummy hash, so
it cannot be told apart by latency either.

### 3.8 Integrations and webhooks

| Method | Path | Role | Notes |
|--------|------|------|-------|
| `GET` | `/v1/adapters` | viewer+ | Registry listing: slug, name, capabilities, JSON Schema for config. Drives the UI form. |
| `GET` | `/v1/projects/{id}/integrations` | admin+ | |
| `POST` | `/v1/projects/{id}/integrations` | admin+ | Config validated against the adapter's schema. |
| `PATCH` | `/v1/integrations/{id}` | admin+ | |
| `DELETE` | `/v1/integrations/{id}` | admin+ | |
| `POST` | `/v1/integrations/{id}/test` | admin+ | Replays a sample payload through `normalise` and returns the canonical events **without** persisting them. |
| `GET/POST/DELETE` | `/v1/projects/{id}/webhooks` | admin+ | Outbound subscriptions. |
| `GET` | `/v1/webhooks/{id}/deliveries` | admin+ | |

Outbound webhook delivery carries `X-AgentWorld-Signature: t=<unix>,v1=<hex>` where `v1`
is `HMAC-SHA256(secret, "<t>.<raw-body>")`. Retries: 8 attempts, exponential backoff from
10s to 6h, then `dead`. Receivers must treat deliveries as at-least-once and dedupe on
`event.id`.

### 3.9 World (presentation)

Separate namespace, admin of looks only. Nothing here affects agent behaviour.

| Method | Path | Role |
|--------|------|------|
| `GET` | `/v1/projects/{id}/world` | viewer+ |
| `PUT` | `/v1/projects/{id}/world/layout` | member+ |
| `PUT` | `/v1/projects/{id}/world/placements/{agent_id}` | member+ |
| `POST` | `/v1/projects/{id}/world/autolayout` | member+ |

```json
{
  "layout": { "theme": "island-temperate", "grid": { "width": 16, "height": 16 },
              "tiles": [{ "q": 3, "r": 5, "terrain": "grass", "decor": "tree" }],
              "landmarks": [{ "kind": "warehouse", "q": 8, "r": 8 }] },
  "placements": [
    { "agent_id": "a7f1...", "building_kind": "workshop", "character_kind": "artisan",
      "tile": { "q": 4, "r": 6 }, "facing": "south-east", "auto_assigned": false }
  ]
}
```

## 4. Ingest plane

Authenticated with `X-AgentWorld-Key`. The key pins the project, so no path or body
parameter names it — a key cannot be pointed at another tenant even by a buggy client.

### 4.1 `POST /v1/ingest/events`

The protocol's single most important endpoint.

```json
{
  "events": [
    { "dedup_key": "run-3f9a:started", "type": "run.started",
      "occurred_at": "2026-10-31T09:13:40.102Z", "agent_key": "etl-worker-eu-1",
      "task_ref": "ticket-8812", "run_ref": "run-3f9a", "payload": {} },
    { "dedup_key": "run-3f9a:step-12", "type": "task.progress",
      "occurred_at": "2026-10-31T09:14:02.511Z", "agent_key": "etl-worker-eu-1",
      "task_ref": "ticket-8812", "run_ref": "run-3f9a", "severity": "info",
      "labels": { "region": "eu-west-1" },
      "payload": { "percent": 45, "message": "parsed 9/20 files" } }
  ]
}
```

Response `202`:

```json
{
  "accepted": 2, "duplicates": 0, "rejected": 0,
  "results": [
    { "dedup_key": "run-3f9a:started", "status": "accepted", "event_id": "e1...", "seq": 448911 },
    { "dedup_key": "run-3f9a:step-12", "status": "accepted", "event_id": "e2...", "seq": 448912 }
  ]
}
```

Semantics:

- Batches up to 500 events or 1 MB. Larger gets `413`.
- **Partial success is normal.** One bad event does not fail the batch; it comes back
  `{"status": "rejected", "error": {...}}` while the rest are accepted. An agent must not
  lose 499 good events to one malformed one.
- `dedup_key` already seen in this project returns `{"status": "duplicate"}` with the
  original `event_id` and `seq`. Safe, cheap retries.
- Unknown `type` is accepted and stored; it folds into nothing (section 5).
- Referenced `agent_key` / `task_ref` / `run_ref` are **upserted** — an agent that has
  never called register still appears, with `status = idle` and an audit note that it
  self-registered. Requiring registration first would make the first-run experience a
  two-step dance for no safety gain, since the API key is already the authorisation.
- `occurred_at` more than 300s in the future is rejected (`future_timestamp`); in the past
  it is accepted at any age, because backfill is a legitimate use.
- At-most-once ordering is not assumed. Reducers are written to tolerate out-of-order
  arrival by comparing `occurred_at` against the state row's last-applied timestamp and
  ignoring stale transitions.

### 4.2 `GET /v1/self/key`

What this key is, as the key itself can see it. The first call an integrator makes after
minting one, and the answer to "is this working and what may it do".

```json
{ "api_key_id": "...", "workspace_id": "...", "project_id": "...",
  "scope": "ingest", "rate_limit_rps": 50, "agent_key_allowlist": ["etl-worker-eu-*"] }
```

Deliberately no name, no creator and no timestamps: those belong to the human who minted
it, and an agent holding the key has no business enumerating facts about the workspace it
sits in. `GET /v1/self` proper — the calling agent's own row — arrives with agents in
Phase 2.

### 4.3 Other ingest endpoints

| Method | Path | Notes |
|--------|------|-------|
| `POST` | `/v1/ingest/heartbeat` | `{"agent_key": "...", "status": "idle", "runtime": {...}}`. Cheap, no event row written unless the status changed. |
| `POST` | `/v1/ingest/logs` | Batch log lines. Below the project's severity floor they are dropped and counted, not stored. |
| `POST` | `/v1/ingest/metrics` | Batch metric samples. |
| `GET` | `/v1/self` | The calling agent's own record. Agents resolve their UUID without a control-plane token. |
| `GET` | `/v1/self/commands` | Pending commands. `?wait=25` long-polls up to 25s. |
| `POST` | `/v1/self/commands/{id}/ack` | `{"status": "accepted"\|"rejected"\|"done", "detail": "..."}`. |
| `POST` | `/v1/self/tasks/claim` | `{"max": 1, "labels": {...}}` — atomic `SELECT ... FOR UPDATE SKIP LOCKED` claim of pending tasks. Returns the claimed tasks and marks them `running`. |

`POST /v1/self/tasks/claim` is the one place an agent changes state without an event —
and it still writes a `task.assigned` event internally, so the audit trail stays complete.

### 4.4 Adapter inbound

`POST /v1/hooks/{integration_id}` — raw body passed to the adapter's `verify` then
`normalise`, and the resulting canonical events go through the identical ingest pipeline.
No adapter has a privileged path into the database; an adapter bug can produce wrong
events but never wrong tenancy.

## 5. Protocol compatibility rules

These are promises, not guidelines, and the compatibility test suite asserts each one:

1. A client may send **unknown event types**; the server stores and broadcasts them.
2. A client may send **unknown payload fields**; they are preserved verbatim.
3. A client may **omit any optional field**; defaults never change meaning across minor
   versions.
4. The server may **add fields** to any response; clients must ignore unknown fields.
5. The server may **add enum members** (a new `agent_status`, a new `task_status`);
   clients must render an unknown member as its raw string rather than crashing.
6. Nothing in the protocol will ever require a UI concept. A headless integration
   that never opens the web app must stay fully functional — and a conformance test runs
   the whole agent lifecycle with the frontend absent.

## 6. Realtime (WebSocket)

`GET /v1/ws/projects/{project_id}?ticket=<ticket>`

Tickets, not JWTs, because browsers cannot set headers on a WebSocket and a token in a
query string ends up in access logs. The client calls
`POST /v1/projects/{id}/ws-ticket` with its JWT, gets a 60-second single-use ticket, and
connects with it.

### Client to server

```jsonc
{ "type": "subscribe",   "channels": ["agents", "tasks", "events", "world"] }
{ "type": "unsubscribe", "channels": ["events"] }
{ "type": "resume",      "cursor": 448912 }
{ "type": "ping" }
```

### Server to client

```jsonc
// 1. immediately on connect
{ "type": "snapshot", "cursor": 448912, "data": {
    "agents": [], "tasks": [], "runs": [], "world": { "layout": {}, "placements": [] } } }

// 2. then deltas, each carrying the monotonic per-project cursor
{ "type": "agent.updated", "cursor": 448913, "data": { "id": "a7f1...", "status": "working",
    "current_task": { "id": "t9...", "progress_percent": 45 } } }
{ "type": "task.updated",  "cursor": 448914, "data": {} }
{ "type": "event",         "cursor": 448915, "data": {} }   // raw event, incl. custom.*
{ "type": "world.updated", "cursor": 448916, "data": {} }

// 3. control frames
{ "type": "pong", "server_time": "2026-10-31T09:14:10Z" }
{ "type": "resync_required", "reason": "cursor_too_old" }
{ "type": "error", "code": "ticket_expired" }
```

Guarantees:

- `cursor` is strictly increasing per project. A client that reconnects with `resume` gets
  every delta it missed, or `resync_required` if the gap exceeds the replay window
  (1 hour / 10,000 events), which it answers by re-fetching the snapshot.
- Deltas are **state snapshots of the changed entity**, not patches. Ordering bugs cannot
  produce a half-applied entity in the UI.
- Heartbeat: server pings every 30s, closes after two misses.
- One socket per project per tab. Channel subscriptions let the island subscribe to
  `agents` and `world` while an open log viewer adds `events`.

## 7. SDK surface (thin by design)

The SDKs are convenience wrappers — buffering, retry with jitter, heartbeat thread,
context managers — over the REST protocol. Everything they do is possible with `curl`,
and the Python SDK's test suite asserts that by driving the same flows through raw HTTP.

```python
from agentworld import AgentWorld

aw = AgentWorld(api_key=os.environ["AGENTWORLD_KEY"])
agent = aw.agent("etl-worker-eu-1", kind="etl",
                 runtime={"language": "python", "framework": "langgraph"})
agent.start_heartbeat()                      # background thread, honours server TTL

for task in agent.claim_tasks(max=1):
    with agent.run(task) as run:             # run.started / run.finished|failed
        for i, f in enumerate(files):
            run.step("parse", kind="io")
            task.progress(percent=i * 5, message=f"parsed {i}/{len(files)}")
        task.complete(result={"flagged": 3}) # task.completed
```

```ts
import { AgentWorld } from "@agentworld/sdk";

const aw = new AgentWorld({ apiKey: process.env.AGENTWORLD_KEY! });
const agent = await aw.agent("support-triage", { kind: "classifier" });
await agent.heartbeat();
await agent.emit("custom.cache_warmed", { entries: 1204 });
```

Both SDKs buffer events and flush on a 200ms timer or 100 events, drop to disk on
prolonged failure where a path is configured, and never throw into the caller's control
flow: a monitoring library that can crash the monitored agent is worse than no monitoring.

## 8. Rate limits

| Endpoint group | Default | Enforcement |
|----------------|---------|-------------|
| `/v1/ingest/events` | `api_keys.rate_limit_rps`, default 50 req/s per key, burst 200 | Redis token bucket |
| `/v1/ingest/heartbeat` | 2 req/s per agent_key | Redis token bucket |
| Control plane reads | 100 req/s per user | Redis token bucket |
| Control plane writes | 20 req/s per user | Redis token bucket |
| WebSocket connections | 20 concurrent per user, 200 per project | Connection registry |

`429` responses carry `Retry-After`, and the SDKs honour it.

## 9. Health and metadata

| Path | Purpose |
|------|---------|
| `GET /healthz` | Liveness. No dependency checks. |
| `GET /readyz` | Readiness: DB and Redis reachable. |
| `GET /metrics` | Prometheus. |
| `GET /v1/meta` | API version, protocol version, registered adapters, server time. |
| `GET /openapi.json` | OpenAPI 3.1, the source for the generated TypeScript client. |
