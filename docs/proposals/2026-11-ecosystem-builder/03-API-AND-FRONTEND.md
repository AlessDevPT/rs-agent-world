# API, backend modules, workspace and world

> Proposal, 2026-11-01. Deliverables 7, 8 and 9.

## 1. Planes — one addition

| Plane | Prefix | Credential | Audience |
|-------|--------|-----------|----------|
| Control | `/v1/workspaces`, `/v1/projects`, `/v1/agents`, `/v1/workflows`, `/v1/executions`, `/v1/approvals`, `/v1/connections`, `/v1/tools`, `/v1/integrations`, `/v1/knowledge`, `/v1/triggers`, `/v1/credentials`, `/v1/world`, `/v1/builder` | Supabase JWT | web app, operator, CI |
| Ingest | `/v1/ingest/*`, `/v1/self/*` | `X-AgentWorld-Key` | monitored and dispatchable agents |
| Adapter inbound | `/v1/hooks/{integration_id}` | adapter-defined, usually HMAC | third-party systems |
| **Trigger inbound** | **`/v1/triggers/{id}/fire/{token}`** | **the token in the path** | **anything that can POST** |
| Realtime | `/v1/ws/projects/{project_id}` | short-lived ticket | web app |

The trigger plane is new and is deliberately its own: a webhook trigger has to be callable
by a system that will never hold an AgentWorld credential — a GitHub webhook, a Zapier
step, a cron service. The token is 32 bytes of `secrets.token_urlsafe`, is the only
credential, is rotatable, is rate-limited per trigger, and grants exactly one thing:
*start this one workflow*. It cannot read anything. Putting it on the ingest plane would
either weaken the ingest key's meaning or require one key per webhook.

K1 still holds: each plane resolves to one principal type and the type checker refuses the
other. `TriggerPrincipal` joins `UserPrincipal` and `KeyPrincipal` as a third frozen class
with exactly one capability.

## 2. Backend modules

```
src/agentworld/
├── domain/                        ← no framework, no provider, no I/O
│   ├── entities.py                + Agent, Workflow, WorkflowVersion, Step, Edge,
│   │                                Connection, Tool, Integration, Credential (no secret
│   │                                field), KnowledgeSource, Trigger, Execution,
│   │                                ExecutionStep, Approval
│   ├── enums.py                   + 8 new enums
│   ├── policy.py                  + 62 new actions, same table (05-PERMISSIONS)
│   ├── protocol/
│   │   ├── envelope.py            NEW  subject + correlation
│   │   ├── types.py               NEW  the registry and payload models
│   │   └── version.py             exists
│   ├── reducers/
│   │   ├── agent.py  task.py  run.py           as designed
│   │   ├── workflow.py            NEW  workflow.* -> executions, execution_steps
│   │   └── approval.py            NEW  approval.* -> approvals, execution_steps
│   ├── orchestration/
│   │   ├── advance.py             NEW  the pure decision function
│   │   ├── decisions.py           NEW  the Decision union
│   │   ├── readiness.py           NEW  edge satisfaction and condition evaluation
│   │   └── validate.py            NEW  can this graph run at all
│   ├── expressions/               NEW  the small evaluator (02-ORCHESTRATION §4)
│   └── keys.py  slugs.py  policy.py  principals.py  errors.py     exist
│
├── services/                      orchestrate; no SQL, no provider SDK
│   ├── agents.py  workflows.py  connections.py  tools.py  integrations.py
│   ├── knowledge.py  triggers.py  approvals.py  credentials.py      all NEW
│   ├── executions.py              NEW  create, apply decisions, cancel, resume
│   ├── ingest.py                  as designed: validate → dedupe → append → fold → publish
│   └── builder.py                 NEW  the conversational ecosystem builder
│
├── repositories/                  the only layer that speaks SQL
│   └── + one module per new aggregate; each scoped, each needing a TenantScope
│
├── infra/
│   ├── providers/                 NEW  base.py (Protocol), anthropic.py,
│   │                                   openai_compatible.py, registry.py
│   ├── tools/                     NEW  base.py, builtin/, mcp_client.py, executor.py
│   ├── secrets/                   NEW  base.py (SecretStore), envelope.py
│   ├── db.py  event_bus.py  redis.py  auth/  hashing.py  logging.py   exist or as designed
│
├── workers/                       step_runner, dispatch_sender, dispatch_reaper,
│                                  scheduler, timeout_sweeper + the designed ones
└── api/
    ├── v1/                        + agents, workflows, executions, approvals,
    │                                connections, tools, integrations, knowledge,
    │                                triggers, credentials, builder, world
    └── ws/                        gateway, frames
```

### Two new import-linter contracts

The existing five stay. These are added because the pivot creates exactly the failure modes
they prevent:

```toml
[[tool.importlinter.contracts]]
# AgentWorld now calls LLM providers, which is precisely when "provider-
# independent" stops being free. Only infra/providers may import an SDK;
# domain/ is already covered by the G1 contract, and services/ is where the
# first convenient `import anthropic` would otherwise appear.
name = "Only infra.providers imports a model provider SDK"
type = "forbidden"
source_modules = ["agentworld.services", "agentworld.repositories",
                  "agentworld.api", "agentworld.workers"]
forbidden_modules = ["anthropic", "openai", "google.generativeai",
                     "mistralai", "cohere", "litellm"]
allow_indirect_imports = true

[[tool.importlinter.contracts]]
# The orchestrator decides; it never performs. An import of a provider, an
# HTTP client or the secret store from the decision layer is the exact shape
# of making `advance` untestable and replay unsafe.
name = "Orchestration decides and never performs"
type = "forbidden"
source_modules = ["agentworld.domain.orchestration", "agentworld.domain.expressions"]
forbidden_modules = ["httpx", "sqlalchemy", "redis",
                     "agentworld.infra", "agentworld.services",
                     "agentworld.repositories"]
```

Both are verified the way Phase 0's were: plant the violation, watch it fail, remove it.

## 3. Control-plane endpoints

Conventions unchanged — RFC 9457 problems, cursor pagination, `Idempotency-Key`, 404 for
invisible, roles from one `authorize()` table.

### Agents

| Method | Path | Role |
|--------|------|------|
| `GET` `POST` | `/v1/projects/{id}/agents` | viewer+ / member+ |
| `GET` `PATCH` `DELETE` | `/v1/agents/{id}` | viewer+ / member+ / admin+ |
| `POST` | `/v1/agents/{id}/test` | member+ |
| `POST` | `/v1/agents/{id}/pause` `…/resume` | member+ |
| `POST` | `/v1/agents/{id}/commands` | member+ |
| `GET` | `/v1/agents/{id}/status-history` `…/runs` | viewer+ |

`PATCH` accepts the definition half and never `status` — the existing rule, now with more
to protect. `POST /…/test` runs the agent once against a sample input without a workflow:
the single most useful affordance when building one, and it is a real execution producing
real events, not a preview.

`pause`/`resume` is honest per mode: a `managed` agent really stops being dispatched; a
`dispatchable` one gets a `pause` command if it advertised the capability and a `409`
naming the mode if it did not; an `observed` one gets a `409` always.

### Workflows and executions

| Method | Path | Role | Notes |
|--------|------|------|-------|
| `GET` `POST` | `/v1/projects/{id}/workflows` | viewer+ / member+ | |
| `GET` `PATCH` `DELETE` | `/v1/workflows/{id}` | viewer+ / member+ / admin+ | |
| `GET` | `/v1/workflows/{id}/versions` | viewer+ | |
| `PUT` | `/v1/workflows/{id}/draft` | member+ | the whole graph, atomically |
| `POST` | `/v1/workflows/{id}/validate` | member+ | **see below** |
| `POST` | `/v1/workflows/{id}/publish` | member+ | freezes a version |
| `POST` | `/v1/workflows/{id}/run` | member+ | manual trigger; `Idempotency-Key` honoured |
| `GET` | `/v1/workflows/{id}/executions` | viewer+ | |
| `GET` | `/v1/executions/{id}` | viewer+ | with steps and timeline |
| `POST` | `/v1/executions/{id}/cancel` `…/pause` `…/resume` | member+ | |
| `POST` | `/v1/executions/{id}/steps/{key}/retry` | member+ | |
| `POST` | `/v1/executions/{id}/input` | member+ | answers `waiting_input` |

`POST /validate` is the endpoint the whole product leans on, and it returns structured
findings rather than a boolean:

```jsonc
{ "publishable": false, "findings": [
  { "severity": "error", "code": "observed_agent_assigned",
    "pointer": "/steps/research",
    "detail": "“Legacy crawler” only reports activity and cannot be given work.",
    "remedy": "Pick a managed agent, or connect this one as dispatchable." },
  { "severity": "error", "code": "tool_not_granted",
    "pointer": "/steps/post/tool_id",
    "detail": "“Writer” has no connection granting send_slack_message.",
    "remedy": "Add a tool grant, or let the builder add it." },
  { "severity": "warning", "code": "consequential_without_approval",
    "pointer": "/steps/post",
    "detail": "This step sends a message and nothing gates it." },
  { "severity": "error", "code": "unreachable_step", "pointer": "/steps/cleanup" },
  { "severity": "error", "code": "cycle", "pointer": "/edges/4" }
] }
```

`detail` is written for a beginner and `remedy` says what to do. This is where "do not
treat a visual line as proof two components can communicate" is actually enforced: a graph
that looks connected and cannot run says so, with a pointer the UI highlights and the
island flashes. `validate` is also what the conversational builder calls before proposing
anything, so the builder cannot produce an unrunnable ecosystem and claim success.

### Approvals

| Method | Path | Role |
|--------|------|------|
| `GET` | `/v1/projects/{id}/approvals?status=pending` | viewer+ |
| `GET` | `/v1/approvals/{id}` | viewer+ |
| `POST` | `/v1/approvals/{id}/decide` | per `approval.required_role` |

One endpoint for grant and deny, `{"decision":"granted","reason":"..."}`, because they are
one decision and two endpoints invite a UI that wires the wrong one.

### Connections, tools, integrations, knowledge, triggers, credentials

| Method | Path | Role | Notes |
|--------|------|------|-------|
| `GET` `POST` | `/v1/projects/{id}/connections` | viewer+ / member+ | |
| `DELETE` `PATCH` | `/v1/connections/{id}` | member+ | |
| `GET` | `/v1/projects/{id}/tools` | viewer+ | builtin + discovered + integration |
| `POST` | `/v1/tools/{id}/try` | member+ | run once with given args; respects approval |
| `GET` | `/v1/providers` | viewer+ | registry: slug, models, config schema |
| `GET` `POST` | `/v1/projects/{id}/integrations` | admin+ | |
| `GET` | `/v1/integrations/{id}/oauth/start` | admin+ | returns the consent URL |
| `GET` | `/v1/integrations/oauth/callback` | — | state-signed; no session needed |
| `POST` | `/v1/integrations/{id}/refresh-tools` | admin+ | re-discover MCP tools |
| `POST` | `/v1/integrations/{id}/test` | admin+ | as designed; persists nothing |
| `GET` `POST` | `/v1/projects/{id}/knowledge` | viewer+ / member+ | |
| `POST` | `/v1/knowledge/{id}/documents` | member+ | upload; extraction is async |
| `GET` `POST` | `/v1/projects/{id}/triggers` | viewer+ / member+ | |
| `POST` | `/v1/triggers/{id}/rotate-token` | admin+ | |
| `GET` `POST` | `/v1/workspaces/{ws}/credentials` | admin+ | **never returns secret material** |
| `POST` | `/v1/workspaces/{ws}/credentials/{id}/rotate` | admin+ | new material, same row id |
| `POST` | `/v1/workspaces/{ws}/credentials/{id}/revoke` | admin+ | reversible by rotating |
| `DELETE` | `/v1/workspaces/{ws}/credentials/{id}` | admin+ | destroys the material; keeps a tombstone |

`GET` returns `display_hint`, `scopes`, `expires_at`, `last_used_at` and `key_id` — what
an operator needs to recognise and audit a credential, and nothing that could be replayed.

**Built in T1, nested rather than id-addressed.** This table originally wrote
`DELETE /v1/credentials/{id}`. An id-addressed route has to resolve a credential id to a
workspace *before* it can authorize the caller, and that resolution is by definition a
cross-tenant query — a fourth entry on the list of three that `repositories/base.py`
keeps deliberately short and reviewable. The workspace is already in the UI's hands
everywhere it would call these, so nesting costs nothing and removes the only reason for
that query to exist. `/v1/api-keys/{id}` keeps the id-addressed shape because an API key
is *presented* to this server, so looking one up cross-tenant is unavoidable; a
credential never is.

Two operations have no route at all. `rewrap_workspace` moves every data key in a
workspace onto the active KEK: an operator action with no UI and no latency budget, and
an endpoint that re-wraps every key in a workspace is a thing an attacker would enjoy
calling. `use` decrypts one credential for one outbound call and takes no principal,
because there is none — the authority came from the execution, not from whoever reads
the row. There is no `credential.read_secret` action at any role for either to
authorize against.

### The builder

| Method | Path | Role | Notes |
|--------|------|------|-------|
| `POST` | `/v1/projects/{id}/builder/sessions` | member+ | |
| `POST` | `/v1/builder/sessions/{id}/messages` | member+ | streams; returns a **plan**, creates nothing |
| `POST` | `/v1/builder/sessions/{id}/apply` | member+ | applies a named plan, atomically |

The split is the whole design and §6 explains it.

### Project overview, revised

The dashboard's single call shifts from agent-and-task counts to ecosystem health:

```jsonc
{ "project": { "id": "…", "name": "Market Intel" },
  "counts": { "agents": { "working": 2, "idle": 3, "error": 0, "offline": 1 },
              "workflows": { "published": 4, "draft": 1 },
              "executions_24h": { "completed": 28, "failed": 2, "running": 1 },
              "approvals_pending": 1,
              "integrations": { "connected": 2, "error": 0 } },
  "attention": [ { "kind": "approval", "id": "appr-21c8",
                   "title": "Post the competitor brief to #market-intel?" } ],
  "throughput_24h": [ { "hour": "2026-11-04T07:00:00Z", "completed": 3, "failed": 0 } ],
  "cursor": 448912 }
```

`attention` is the field the product is organised around: the island's "requires
attention" state, the nav badge and the Live Mode bell all read it, so there is one answer
to "what needs me" rather than three that can disagree.

## 4. Realtime

Frames extend the designed set rather than replacing it. Snapshot, then deltas carrying a
monotonic per-project cursor; `resume`, `resync_required`, ping/pong unchanged.

**That cursor is the per-project `events.seq`, and there is only one of it (P9).**
Definition deltas and execution deltas share a single ordered cursor domain, so a client
holds one number and `resume` means the same thing for both kinds. The snapshot's `cursor`
is a value from that same sequence, committed as of the moment the snapshot was taken.

```jsonc
{ "type": "snapshot", "cursor": 448912, "data": {
    "agents": [], "workflows": [], "connections": [], "integrations": [],
    "executions": [], "approvals": [], "world": { "layout": {}, "placements": [] } } }

// definition deltas — config changes. The FRAME names below are what a client
// sees; the PERSISTED events behind them are `definition.*` types, which is a
// non-folding namespace, so a replay can never re-create a definition (P9, P10.1)
{ "type": "agent.updated",       "cursor": 448913, "data": {} }
{ "type": "workflow.updated",    "cursor": 448914, "data": {} }
{ "type": "connection.updated",  "cursor": 448915, "data": {} }

// deletion is a tombstone, not an emptied entity (P10.2). Connections are
// the only definition entity that is deleted; agents and workflows are
// archived, and an archive is an `.updated` frame (P11.4)
{ "type": "connection.deleted",  "cursor": 448916, "data": { "id": "…" } }

// execution deltas — folded from the event log
{ "type": "execution.updated",   "cursor": 448917, "data": {} }
{ "type": "step.updated",        "cursor": 448918, "data": {} }
{ "type": "approval.updated",    "cursor": 448919, "data": {} }

// the raw event, for the activity feed and for island animation intents.
// Definition events are NOT delivered here (P10.3)
{ "type": "event",               "cursor": 448920, "data": {} }
```

Deltas stay whole-entity snapshots, not patches, so an ordering bug cannot produce a
half-applied entity. Channels (`agents`, `workflows`, `executions`, `approvals`, `events`,
`world`) let Build Mode subscribe to definitions and Live Mode add executions and events,
rather than every tab receiving everything.

**The eleven persisted types are enumerated in P11**, in the `definition.*` namespace,
each with `folds_into=()` and the subject `SubjectKind.PROJECT` carrying the entity type and
uuid in its payload. Agent and workflow archive and restore are `.updated` frames, because
an archived entity stays addressable; only `definition.connection.deleted` produces a
tombstone. Model profiles are **out of scope** for Phase 3 definition deltas: they are
workspace-scoped and have no per-project cursor to carry (P11.5).

**A frame is not the record behind it (P10).** The durable record of a definition change
is a row in `events` carrying **identity and the operation only**; the whole-entity `data`
above is read from the definition table when the frame is built. That split is what keeps
`instructions`, `labels`, `model_overrides` and `dispatch` - free-form fields that may hold
an endpoint or a token - out of an append-only, retained log, while still serving the
documented frame to a consumer authorized to read the entity.

**The `event` channel excludes definition events (P10.3).** The raw frame above is the
activity feed and the island's animation source. Definition events are rows in the same
table, so without that exclusion configuration history would reach every `viewer` through
the feed. A definition change reaches a client as a definition delta on its own channel,
or not at all.

**The protocol above is approved and implemented, 2026-11-26.** A definition change is
recorded durably in the same transaction as the mutation and published only after that
transaction commits, because otherwise `resume` cannot replay it - a crash between the
commit and the publish would drop a delta that nothing had recorded. Publication is
**at-least-once**: a duplicate after a crash is expected, and a client suppresses it by
discarding any frame whose `cursor` it has already applied. Nothing here claims
exactly-once delivery. See P9 and P10 in
[`07-DECISION-RECORD.md`](07-DECISION-RECORD.md) §6, and R7, R8, R10, R11 and R13 in
[`04-ROADMAP-AND-MVP.md`](04-ROADMAP-AND-MVP.md).

**Four things the implementation settled that this section does not specify**, recorded in
[`21-M5-REALTIME-SPINE.md`](21-M5-REALTIME-SPINE.md) rather than left to be inferred from
the code. The connection carries an optional `cursor` query parameter, which is the
connect-time form of the `resume` frame - the frame is honoured too, but a socket cannot
decline the snapshot that `docs/03-API.md` §6 sends immediately on connect, and a client
that has a cursor does not want one. There is a channel per key of the snapshot's `data`
plus `events`, which adds `connections` and `integrations` to the six named above - with
two qualifications that document records rather than glosses: `step.updated` rides
`executions` although no snapshot key describes steps, and `integrations`, `approvals` and
`world` are advertised channels that no frame carries yet. The server sends **no**
unsolicited *frame*, so there is no heartbeat frame - §6's frame list has no
server→client `ping` either, and its "server pings every 30s" guarantee is the transport
keepalive, which uvicorn performs. And a refused
ticket is answered with the documented `{ "type": "error", "code": … }` frame before the
socket closes - which is what R1's "before a single frame is sent" protects, since no
frame of *state* precedes it and a bare close leaves a browser nothing to show.

## 5. The world: Build Mode and Live Mode

### The contract, extended not replaced

K17 stays: the island is a projection and `project()` is pure and Phaser-free. Build Mode
needs the island to *create* things, which is exactly where a design turns the island into
the source of truth. It does not have to.

```ts
// Two projections. Both pure, both unit-tested with no canvas.
projectBuild(definition: DefinitionState, layout: LayoutConfig): WorldState
projectLive(definition: DefinitionState, execution: ExecutionState,
            recent: readonly Event[], layout: LayoutConfig): WorldState

// New, and the reason Build Mode does not break the contract: a gesture
// becomes a described intention, with no knowledge of HTTP.
interpret(gesture: Gesture, context: WorldContext): Intent[]
```

**`projectLive`'s signature, amended 2026-12-04.** The implementation takes
`projectLive(definition, layout)`. At I1 an agent's `status` is folded onto the agent
and arrives on an `agent.updated` delta, so the definition view already carries
everything Live Mode draws; `execution` is added when I2 lights the running workflow's
factory, and `recent` with the event-keyed animations of I2 and Phase 9. The reasoning
is P15 in [`07-DECISION-RECORD.md`](07-DECISION-RECORD.md), which also supersedes this
section's later "status arrives at render time, as `projectLive`'s second argument":
status arrives in the definition view. `interpret`'s signature is unbuilt and unchanged.

> **`interpret` built 2026-12-04.** The signature in the block above stands, and
> it is no longer unbuilt. `Gesture` is a `pick` (a node, or empty ground), a
> `drag` whose `tile` the scene has already resolved, or a `key` with its
> modifiers. `WorldContext` is `mode`, `selection`, the projector's `entities`,
> the `grid`, and `can`. The intents this slice emits are `Select`,
> `ClearSelection`, `OpenInspector` and `MovePlacement`. A pick yields `Select`
> and `OpenInspector` in Build and in Live; Live's panel is read-only
> presentation. A drag or a key-move is emitted only in Build, only when
> `can.arrange`, and only when the destination tile can hold the footprint.

```
world/
  types.ts          WorldState, WorldEntity, AnimationIntent, Gesture, Intent
  projector/        projectBuild, projectLive, rules tables     (pure, no React, no Phaser)
  interpreter/      interpret()                                  (pure, no React, no Phaser)
  dispatch/         Intent -> control-plane call                 (the ONLY layer that fetches)
  phaser/           scene, tilemap, sprites, camera              (quarantined)
  bridge/           React <-> Phaser mount, one store subscription
```

Phaser raises gestures and never calls an API. `interpret` is pure, so "dragging a
building from the plaza onto a tile creates an agent there" is a unit test, not a manual
click-through. A third eslint boundary covers `world/interpreter/**` with the same
restrictions as the projector; `world/dispatch/**` is the one directory permitted to import
`@/lib/api`.

> **Dispatch amended 2026-12-04.** The tree line above says
> `Intent -> control-plane call`, and the sentence above says `world/dispatch/**`
> is the one directory permitted to import `@/lib/api`. Both are superseded by
> the gesture layer that landed the same day. Dispatch is
> `dispatch(intent, deps, ui) -> Effect`. An `Effect` is either
> `{kind:'ui', ui}` — `UiState` is `{selection, inspector}`, the only state the
> island owns — or `{kind:'call', result}`, the `WorldActionResult` of an
> action the caller injected. Dispatch imports neither `@/lib/api` nor `app/`,
> and it does not fetch. It is the only layer that invokes a world mutation,
> and it does so only through those injected actions (`autolayout`, and
> `movePlacement` once `PUT …/world/nodes/{kind}/{node_id}` exists). Until that
> route exists, dispatch answers a `MovePlacement` it is allowed to perform
> with `{ok:false, message:'not_available'}`. That deferral is I2. `can` on
> `WorldContext` is UX suppression only; the API remains the authority, and
> dispatch re-checks `mode` and `can` before it calls anything.

**Deleting `world/phaser/` still leaves a working product**, which remains a test: the
backend suite and the non-world web suite stay green with it removed from the build.

> **Renderer decided 2026-12-04 (P16).** Every `Phaser` and `world/phaser/` / `phaser/`
> name in this section — the "Phaser-free" sentence, the tree, "Phaser raises gestures",
> and this deletion sentence — is annotated, not rewritten. The renderer is three.js via
> `@react-three/fiber` and `@react-three/drei`. The quarantined directory is
> `world/scene/`. The deletion test now reads: deleting `world/scene/` still leaves a
> working product. The pure layers stay free of React and of the renderer. Phaser stays
> banned. No dependency and no `world/scene/` directory are added by the decision.

### Build Mode

The island as an editor over the definition graph. No animation, no execution state.

| Gesture | Intent | Becomes |
|---------|--------|---------|
| drag a building from the palette onto a tile | `CreateAgent` | `POST /v1/projects/{id}/agents` + a placement |
| drag an existing building | `MovePlacement` | `PUT /v1/projects/{id}/world/nodes/{kind}/{node_id}` |
| drag from one building to another | `CreateConnection` | `POST /v1/connections`, kind inferred from the pair |
| drag onto a factory | `AssignStep` | `PUT /v1/workflows/{id}/draft` |
| click a building | `OpenInspector` | opens the panel — no call |
| drop a portal | `CreateIntegration` | starts the guided connection flow |
| drop a signal tower | `CreateTrigger` | opens the trigger form |
| delete | `DeleteNode` | `DELETE`, with a confirmation naming what depends on it |

**`MovePlacement`'s path corrected 2026-12-02.** This row said
`PUT …/world/placements/{node}` while the Island API table below says
`PUT …/world/nodes/{kind}/{node_id}`, and the contradiction resolves without a product
decision: `world_placements` is the superseded design this proposal replaced — §10 of
`01-DOMAIN-AND-PROTOCOL.md` turns that one table, keyed on `agent_id`, into four — and a
path with no `{kind}` cannot address a `world_nodes` row at all, since its key is
`(project_id, node_kind, node_id)` and six kinds share the id column. The API table is
the normative list, I1/I2's own milestone table below writes `MovePlacement` as
`PUT …/world/nodes/…` too, and this row was a leftover.

Two honesty rules, both enforced by `validate`:

- A line drawn between two things that cannot talk is drawn **broken** — dashed, amber,
  with the `validate` finding as its tooltip — rather than refused silently or accepted
  falsely. The user sees that they tried, and why it does not work.
- A workflow with `publishable: false` shows its factory unlit, and the start button says
  what is missing. Build Mode never implies something will run when it will not.

### Live Mode

The island as a projection of execution state. Read-only except for intervention.

| Domain fact | Island expression |
|-------------|-------------------|
| `agent.status = working` | character at its building, work animation, chimney smoke |
| `agent.status = idle` / `offline` / `error` / `paused` | idles outside / shuttered / red glow, slumped / asleep |
| `execution.status = running` | the workflow's factory lit, conveyor moving |
| `workflow.step_dispatched` | a crate leaves the factory towards the assignee's building |
| `workflow.step_started` | character walks in, work animation |
| `run.step_finished` | one progress notch on the building's banner |
| `workflow.step_succeeded` | a resource token flows along the connection to the next step |
| `workflow.step_failed` | smoke puff, red flash, the crate stops on the road |
| **`approval.requested`** | **the town hall rings; a queue forms; the branch visibly stalls** |
| `approval.granted` | the gate opens and the crate moves on |
| `tool.invoked` | a beam from the building to the integration portal |
| `execution.status = waiting_input` | a question mark over the factory |

Interventions available from Live Mode, each one an ordinary API call: approve or deny from
the town hall, retry a failed step from the stopped crate, cancel an execution, answer a
`waiting_input` prompt.

Every animation above is keyed to a row in `events`. The projector takes `recent: Event[]`
and emits `AnimationIntent`s; it has no timer and invents nothing. A Playwright test
ingests one `workflow.step_dispatched` and asserts the scene receives a `walk_to` for that
entity — the same test the previous roadmap specified, against the new event.

### Legibility: the island must answer six questions without a click

The island's purpose is to show the state and structure of a whole ecosystem **at a
glance**. An island that requires opening every building to find out what is happening is a
worse agents list, and the failure is gradual enough to go unnoticed — which is why it gets
explicit criteria rather than a judgement call.

Six things must be readable from a static view, with no selection and no hover:

| Question | How it is answered visually | Encoded by |
|----------|----------------------------|-----------|
| **What is each agent's status?** | building tint and a corner badge glyph | colour **and** shape, never colour alone |
| **How far has each workflow got?** | the factory's banner shows `3/5`, and completed steps are lit along the line | position and a number |
| **Which connections are active right now?** | the route animates in Live Mode; idle routes are static and dimmer | motion |
| **Which integrations are disconnected?** | the portal is dark with a broken-link glyph; its routes are drawn dashed | shape and line style |
| **What is waiting for me?** | the town hall carries a count badge, and a persistent banner names the oldest item | number and text |
| **What needs attention?** | an amber or red marker above the object, **and** the same items listed in a side rail that does not require the island at all | redundant channels |

Three rules that keep it legible rather than decorative:

- **Never colour alone.** Every state uses a glyph or a shape as well, so the island works
  for a colour-blind user and in a screenshot pasted into a chat.
- **Attention is never only on the island.** The side rail reads the same `attention` field
  from `GET /v1/projects/{id}/overview` that the nav badge does, so a user who never opens
  the island misses nothing. One source, three presentations.
- **Counts are exact, not indicative.** `3/5` comes from `execution_steps`. A progress bar
  interpolated by a timer would be inventing activity, which the whole design forbids.

Clicking any building or character opens a **contextual panel**: what this object is, its
current state, its recent history, and its configuration in Simple mode with a link to
Advanced. It is the same component the object's own page uses, so there is one form to keep
correct. Clicking a route opens the connection it represents; clicking the town hall opens
the approval queue.

**The acceptance test is a legibility protocol, not an opinion.** Five people who have not
seen the project are shown one static screenshot of an island in a contrived state — two
agents working, one errored, one offline, a workflow half done, a disconnected Slack portal,
one pending approval — and asked the six questions above. The criterion is **at least four
of five correct on every question**, with no explanation given beforehand. It is run again
at the end of Phase 9 with real art. Cheap, repeatable, and it fails loudly when the island
has drifted into decoration.

### The layout is its own persisted model

`world_placements`, keyed on `agent_id`, becomes four tables — `world_layouts`,
`world_districts`, `world_nodes`, `world_routes` — specified in
`01-DOMAIN-AND-PROTOCOL.md` §10. They hold position, size, appearance, grouping and visual
routing, and **no column that mirrors execution state**.

What that buys the frontend:

- **Dragging a building is a `world.update` call and nothing else.** No event, no audit row,
  no agent mutation, and the weakest role that can change anything at all
  (`05-PERMISSIONS.md` §2). A `viewer` watching an execution cannot rearrange the island
  under the person building it.
- **An offline, archived or broken agent keeps its node and stays visible.** The shuttered
  building *is* the information. An island that empties itself when things go wrong would be
  useless at exactly the moment it matters.
- **Rerouting a road changes no grant.** `world_routes.waypoints` is how a line is drawn;
  `connections` is whether the relationship exists.
- **Status arrives at render time**, as `projectLive`'s second argument, never from the
  layout tables.

Autolayout exists so the island is never empty, and a manual placement sets
`auto_assigned = false` and is then never overwritten — the existing rule, unchanged.

**What "runs on creation" means, settled on 2026-12-02.** This sentence used to say
"autolayout runs on creation", which named no trigger: the endpoint below is the only
write path, nothing calls it when a project or an agent is created, and nothing should —
a placement written by `POST …/agents` would make the one `INSERT` into `agents` able to
fail because a tile was taken, and would put a presentation write inside a domain
operation. **The island calls it**, at the point where it initialises a project's view,
and the rule it has to respect is the permission: the route is `member+` while reading an
island is `viewer+`, so a viewer renders whatever placements exist and never attempts the
write. The call is idempotent and cheap to repeat, which is what makes "call it on
initialisation" a safe rule rather than a race: an agent registered since the last call
gets its tile on the next one.

**What the backend decides, and what it leaves to the island.** The endpoint gives every
agent without a node a free tile, deterministically — row-major across the grid, in
agent-id order — and copies the agent's own `agents.kind` into `building_kind`. That
column is unvalidated free text, so **the sprite set must have a fallback for a
`building_kind` it does not recognise**; an unknown `kind` must render as the default
building rather than as nothing. A grid with fewer free tiles than agents places what
fits and succeeds, so growing the grid and calling again places the remainder.

**What it does for an archived agent, stated without overstating it.** Nothing removes a
node, so a placed agent keeps its tile through being archived and restored — which is
the guarantee two bullets up, and what `test_world_separation.py` pins. The auto-layout
places only the agents the default listing returns, so an agent archived *before* it was
ever placed gets no tile, and gets one on the first call after it is restored. Restoring
an agent does not place it; the next auto-layout does.

### Island API

| Method | Path | Role |
|--------|------|------|
| `GET` | `/v1/projects/{id}/world` | viewer+ |
| `PUT` | `/v1/projects/{id}/world/layout` | member+ |
| `PUT` | `/v1/projects/{id}/world/nodes/{kind}/{node_id}` | member+ |
| `DELETE` | `/v1/projects/{id}/world/nodes/{kind}/{node_id}` | member+ |
| `PUT` | `/v1/projects/{id}/world/routes/{kind}/{route_id}` | member+ |
| `GET` `POST` `PATCH` `DELETE` | `/v1/projects/{id}/world/districts` | member+ |
| `POST` | `/v1/projects/{id}/world/autolayout` | member+ |

**Two of these are built.** The `GET` landed on 2026-12-01 and the auto-layout on
2026-12-02; the five remaining write rows arrive with the client that issues them. The
auto-layout answers **200** with the `GET` body rather than 201 with a location — it
addresses no new resource, the thing it builds *is* the island, and a second call writes
nothing — which this table did not say and now does.

`DELETE` on a node removes the placement, not the agent. The confirmation dialog says so,
because "delete" on a building is the single most likely place for a user to destroy
something they meant to tidy away.

### The prototype milestone, and what it deliberately omits

The island ships early — Phases 3 and 4 in `04-ROADMAP-AND-MVP.md` — on the **real**
`projector/` + `interpreter/` + `dispatch/` architecture, so the prototype is extended
rather than replaced. Build Mode and Live Mode exist as distinct concepts from the first
commit even while each does little.

**Milestone I1 (Phase 3) — the island renders the real backend**

| Capability | Shape at I1 |
|-----------|-------------|
| Display actual backend objects | agents from `GET /v1/projects/{id}/agents`, placed from `world_nodes` |
| Agents as buildings and characters | one building sprite per `building_kind`, one character per `character_kind`; small sets |
| Select an object | click → `OpenInspector` intent → the same panel the agents page uses |
| Open configuration panels | the real agent form in Simple mode, not an island-specific one |
| Display actual agent statuses | a tint and a badge per status, from live WebSocket deltas |
| Build / Live distinction | a toggle. Build allows select and move; Live is read-only and shows status |

**Milestone I2 (Phase 4) — the island becomes a workspace**

| Capability | Shape at I2 |
|-----------|-------------|
| Add objects | drag from a palette → `CreateAgent` → the ordinary `POST` |
| Move objects | drag → `MovePlacement` → `PUT …/world/nodes/…` |
| Display connections | straight or waypointed routes from `connections`, drawn per `world_routes` |
| Create connections | drag building to building → `CreateConnection`, kind inferred |
| Live step progress | the executing step's building is lit; its name is on the banner |
| Broken connections | drawn dashed and amber with the `validate` finding as the tooltip |

**Explicitly not at I1 or I2**, and the omission is the point: walk cycles, resource
tokens flowing along roads, chimney smoke, crates, the town-hall bell, camera easing,
object pooling, districts, custom themes, sound. Those are Phase 9. The prototype exists to
prove the **interaction model** — that a user can understand and manipulate an ecosystem
spatially, and that real backend state drives it — not to look finished. Building the
animation system first would mean tuning easing curves before knowing whether anyone can
find the configure button.

One consequence worth stating: at I1 and I2 the island is **not** the recommended way to do
anything. The plain pages do everything it does and more. That is deliberate — it keeps the
island optional while it is still unproven, and it means the Phase 8 workspace is not
racing to catch up with it.

## 6. The web workspace

**Usable entirely without the island**, which is a product requirement and a test. Every
object has a conventional list, detail and form; the island is a second view of the same
data, and a user who never opens it can build and run everything.

```
/w/[workspace]/p/[project]
  ├── overview            counts, attention queue, recent executions
  ├── world               the island — Build / Live toggle
  ├── agents              list → detail: definition, tools, knowledge, runs, history
  ├── workflows           list → editor: graph (DAG canvas) + step inspector + validate
  ├── executions          list → timeline: steps, inputs, outputs, events, retry
  ├── approvals           the pending queue, decide inline
  ├── integrations        connect, OAuth, discovered tools, test
  ├── knowledge           sources, documents, index status
  ├── triggers            schedules, webhook URLs, event subscriptions
  └── settings            members, API keys, credentials, model profiles, world theme
```

Note that the workflow editor is a plain DAG canvas, not the island. The island is for
understanding and watching an ecosystem; a 14-step workflow is edited more comfortably on
a left-to-right graph. Build Mode places and connects *components*; the workflow editor
arranges *steps*. Forcing one to do both makes both worse.

### Simple and advanced modes

Every form has both, and the split is declared per field in one schema rather than decided
per form:

| | Simple | Advanced |
|---|--------|----------|
| Agent | name, what it does (one line), what it should do (prose), a "Fast / Careful" choice, tool checkboxes, **the egress summary below** | full instructions, model profile, parameter overrides, `max_turns`, timeout, dispatch config, labels |
| Workflow step | "who does this", "what do they get", "needs approval?" | `input_mapping` expressions, `max_attempts`, timeout, `on_failure`, conditions |
| Integration | a guided connect button and a plain-language scope list | endpoints, headers, HMAC, discovered schemas |
| Trigger | "every weekday morning" | cron, timezone, overlap policy |

Two rules that keep this from becoming two products:

- **Simple mode never writes a value Advanced cannot show.** "Every weekday morning" is
  stored as `0 7 * * 1-5`, and Advanced shows that string. No hidden state, no setting that
  only one mode can express, so a user who graduates loses nothing.
- **Simple mode's defaults are safe, not clever.** `requires_approval` defaults on for any
  `consequential` tool. A beginner's first workflow asks before it sends.

### Making outward reach visible

A user has to be able to tell, without reading a tool schema, that an agent can send
information out of AgentWorld. So every agent surface — its page, the island's contextual
panel, and the builder's plan — carries an **egress summary** computed from its granted
tools' `side_effect` classification and their declared destinations:

> **Can send data out:** Slack (`#market-intel`), any web address.
> **Can only read:** your uploaded documents, web search.

Three rules:

- It is **derived, never authored.** The summary is computed from `connections` of kind
  `grant_tool` joined to `tools.side_effect`, so it cannot drift from what the agent can
  actually do, and granting a tool updates it with no second edit.
- **"Any web address" is said in those words** when `http_request` is granted, because that
  is the honest description and it is the grant most worth a second thought.
- It appears in the **builder's plan before apply**, in the `requires_consent` block, so
  the user sees the reach before agreeing rather than after.

This is a mitigation for risk R1 (`07-DECISION-RECORD.md` §5): it does not stop a
determined exfiltration, it makes the capability that enables one visible at the moment it
is granted.

The word "LLM" does not appear in Simple mode. Neither does "token", "temperature",
"prompt", "schema" or "webhook". That is a copy rule with a lint check on the
simple-mode string catalogue, because it is the first thing that erodes.

## 7. The conversational ecosystem builder

A *writer* of the domain model, which is why the complete version comes after the model
settles — built before that, it is rewritten with every change to it.

But it is also the product's clearest differentiator, so a **deliberately limited
prototype ships in Phase 4**, on the final architecture rather than a temporary one. §7.1
sets out how the capability is narrowed without the design being narrowed.

### Propose, then apply — never one step

```
POST /v1/builder/sessions/{id}/messages
   "I want an agent that researches competitors every morning, sends findings to a
    writer, and asks me to approve the article before publishing."

-> streams back a PLAN, and creates nothing:

{ "plan_id": "plan-5d2c",
  "summary": "Two agents, one four-step workflow, a weekday 07:00 schedule, and an
              approval before anything is posted.",
  "reuses": [ { "kind": "integration", "id": "…", "name": "Slack (workspace)",
                "why": "already connected, and has the channel you mentioned" } ],
  "creates": [
    { "kind": "agent", "name": "Competitor researcher", "mode": "managed",
      "model_profile": "Careful reasoning", "tools": ["web_search"] },
    { "kind": "agent", "name": "Brief writer", "mode": "managed",
      "model_profile": "Careful reasoning", "tools": [] },
    { "kind": "workflow", "name": "Competitor brief", "steps": [
        { "key": "research", "kind": "agent_task", "agent": "Competitor researcher" },
        { "key": "write",    "kind": "agent_task", "agent": "Brief writer",
          "input_from": "research" },
        { "key": "approve",  "kind": "approval",
          "title": "Post the competitor brief?" },
        { "key": "post",     "kind": "tool_call", "tool": "send_slack_message" } ] },
    { "kind": "connection", "kind_detail": "grant_tool",
      "from": "Competitor researcher", "to": "web_search" },
    { "kind": "trigger", "kind_detail": "schedule", "cron": "0 7 * * 1-5",
      "timezone": "Europe/Lisbon" } ],
  "requires_consent": [
    { "code": "consequential_tool",
      "detail": "“Brief writer” will be able to post to Slack. Every post is gated by
                 the approval step above." } ],
  "validation": { "publishable": true, "findings": [] },
  "estimated_cost_note": "Roughly 20k tokens per run on the chosen profile." }
```

The user sees it as a diagram on the island and as a list, edits it conversationally
("make it 6am", "use the fast model for research") or by hand, and only then:

```
POST /v1/builder/sessions/{id}/apply  { "plan_id": "plan-5d2c" }
```

### What the builder may and may not do

| | |
|---|---|
| Writes through | the ordinary service layer — the same `authorize()`, the same audit rows, the same validation |
| Reuses | existing agents, tools, integrations and knowledge where compatible, and says which and why |
| Creates in | **one transaction.** A half-built ecosystem is worse than none |
| Always leaves | workflows **unpublished** and triggers **disabled**. Applying a plan never starts anything |
| May never | create or modify a credential, widen an existing grant, enable a trigger, publish a workflow, or grant a `consequential` tool without an explicit `requires_consent` the user accepted |
| May never | exceed the user's own role. A `member` applying a plan cannot create an integration, and the plan says so instead of failing at apply |
| Is bounded by | a per-plan object cap and a per-session rate limit, so one sentence cannot create 400 agents |

`validation.publishable` comes from the same `POST /workflows/{id}/validate` the UI calls,
run against the proposed graph before the plan is shown. The builder therefore cannot
propose an ecosystem that will not run and call it done.

### 7.1 The early prototype, and how it extends rather than gets replaced

The prototype is the full design with a **smaller tool surface**. Nothing about the plan
schema, the propose/apply split, the transaction boundary or the permission model is
provisional.

```python
# domain/builder/capabilities.py — pure, and the only thing that changes per phase.
class BuilderCapability(StrEnum):
    CREATE_AGENT      = "create_agent"        # Phase 4
    CREATE_CONNECTION = "create_connection"   # Phase 4
    CREATE_TEAM       = "create_team"         # Phase 4
    CREATE_WORKFLOW   = "create_workflow"     # Phase 10
    CREATE_TRIGGER    = "create_trigger"      # Phase 10
    CREATE_INTEGRATION = "create_integration" # Phase 10
    CREATE_KNOWLEDGE  = "create_knowledge"    # Phase 10
    MODIFY_EXISTING   = "modify_existing"     # Phase 10
    GRANT_TOOL        = "grant_tool"          # Phase 10
```

The enabled set is configuration. The model is handed tool definitions for exactly the
enabled capabilities, and a plan containing anything else is rejected by the plan validator
before a user ever sees it — so the prototype cannot half-propose a workflow and fail at
apply.

**What the prototype can do (Phase 4)**

| Capability | Example |
|-----------|---------|
| Create agents from natural language | *"a researcher and a writer"* → two `managed` agents with roles, instructions and a default model profile |
| Create simple connections | a `delegate` connection from researcher to writer |
| Create a basic multi-agent team | the two above, plus a two-step sequential workflow compiled from the delegation — see below |
| Present a structured proposal | the same `plan` object the complete builder returns, rendered as a list and previewed on the island |
| Confirm or reject | `POST …/apply` with the `plan_id`, or discard. Nothing is created until then |
| Show the result in the workspace | the applied objects appear on the island and in the agents list, via the ordinary realtime deltas |

**`create_team` compiles to a real workflow.** This is the decision that keeps the
prototype from becoming throwaway architecture: a "team" is not a new entity and not a
special execution path. The builder emits a `workflow_version` with one `agent_task` step
per member, wired in the order the delegation implies, and it runs on the same orchestrator
as everything else. There is exactly one execution engine in the product at every point in
its life.

**What the prototype cannot do**, and says so in plain language when asked: workflows with
branches or approvals, integrations, triggers, knowledge sources, tool grants, or modifying
anything that already exists. Asked for one, it answers what it can build now and what has
to be done by hand — rather than attempting it and producing something that fails
`validate`.

**What does not change between the prototype and the complete version**

- the plan schema, including `reuses`, `creates`, `requires_consent` and `validation`
- propose-then-apply, with nothing created on propose
- one transaction on apply; a half-built ecosystem is worse than none
- workflows left unpublished and triggers left disabled
- `builder.apply` bounded by the caller's own permissions, refused at plan time
- per-plan object caps and per-session rate limits
- `services/builder.py` as a client of the ordinary services, with no privileged path

So Phase 10 adds capabilities to an enum and tool definitions to a prompt. It does not
revisit the architecture, which is the whole reason the prototype is worth shipping early.

### Architecturally

`services/builder.py` is a *client of the control plane's own services*, not a privileged
path into the repositories. It uses a model through `infra/providers` with the domain
schemas as its tool definitions — `create_agent`, `create_workflow`, `connect`,
`add_trigger` — so the thing constraining it is the same validation that constrains a
human. It never touches Phaser or `WorldState`: it emits domain objects, and the island
shows them because `projectBuild` projects them. The brief's *"It should not directly
manipulate Phaser objects as the source of truth"* is satisfied by the builder having no
access to them at all.
