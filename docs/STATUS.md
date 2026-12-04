# AgentWorld — what is built, and what is left

> **Measured, not remembered.** This file was first written against the worktree on
> **2026-11-20**, at commit `ad4a189` plus the ledger reconciliation committed with it,
> and is revised at each landing rather than rewritten.
>
> **Revised 2026-12-04**, at commit `ef5cc47` plus the frontend work described below,
> which is in the worktree and lands with this edition. **What was re-measured that day
> is the web app**: §2.2, §3.2, §4's web bullets, §5's step 8 and §6. The backend
> sections carry the dates of their own landings.
> Where a plan document disagreed with the code, the code won — and on 2026-11-20
> the disagreements were written back into the plan: the eight decisions are P1-P8 in
> [`proposals/2026-11-ecosystem-builder/07-DECISION-RECORD.md`](proposals/2026-11-ecosystem-builder/07-DECISION-RECORD.md)
> §6.
>
> **This file has no date in its name on purpose.** Its predecessor was
> `STATUS-2026-11-17.md`, and seven documents linked to it by that name — so the moment it
> was re-measured, every one of those links pointed at a date that was no longer the
> status. The date lives in the line above instead, where updating it is the same edit as
> updating the content.
>
> This file is the status. The *reasoning* lives in
> [`proposals/2026-11-ecosystem-builder/`](proposals/2026-11-ecosystem-builder/README.md);
> the pre-pivot contract set, [`01`](01-ARCHITECTURE.md)–[`05`](05-ROADMAP.md), is history
> with banners saying so.

---

## 1. One-screen summary

| | | |
|---|---|---|
| **Phase 0** Foundations | ✅ complete | monorepo, compose stack, CI, green from a fresh clone |
| **Phase 1** Tenancy and auth | ✅ complete | Supabase JWT, workspaces, members, roles, API keys, RLS |
| **Phase 2** Core model and protocol | ✅ complete | 30 tables, 26 migrations, event sourcing, replay, outbox. 13 of 14 ledger criteria met, the 14th untestable until Phase 7 |
| **Phase 3** Execution core + island skeleton | 🟡 **Track A all but the live call, Track B started and rendering nothing** | Phase 3 is T0–T8 + T13. **33 of 38 ledger boxes ticked**: the 13 of the 2026-11-20 reconciliation, R1-R14 with the realtime spine on 2026-11-26, T13's three on 2026-11-28, T7a's two on 2026-11-29 — the second of those amended, because the event route it named folds into nothing — and T8's `on_failure = 'fail'` on 2026-11-30. The 5 open boxes: all four island boxes, and the live provider call — which T13 did not close, which now covers two providers, and which also wants a run trace no managed dispatch creates a `runs` row for. The `world/nodes` read API landed on 2026-12-01 and ticked **none** of them, which is what being step 7 rather than one of the 38 means: the four island boxes needed it, and they stay open because Track B has not started. The second blocker behind it — that nothing wrote a `world_*` row for an island to render — closed on 2026-12-02 with `POST /v1/projects/{id}/world/autolayout`, the first production write path to those tables. That ticked **none** of the 38 either: the island boxes are frontend boxes, and the route has no caller until the island calls it. **Track B stopped being empty on 2026-12-03**, and still ticks nothing: the web realtime client landed that day - `lib/realtime/`, the socket the statuses arrive over - and the island's projector on 2026-12-04, with the third G8 lint rule for `world/interpreter/**`. Three of the four boxes now have their logic written and unit-tested. **None of it is mounted**: no page constructs the provider, there is no `world/phaser/` and no scene, so nothing renders - and all four boxes are claims about what renders. **Corrected 2026-12-04:** `/w/{ws}/p/{p}/island` mounts the provider and calls auto-layout once for a member whose snapshot has no placements. The page shows connection state and counts. No buildings are drawn, so the four boxes stay open and the count stays 33 of 38. |
| **Phase 3a** Approvals, MCP tools, dispatchable agents | ⬜ not started | until it lands, consequential actions are refused at publish rather than gated |
| **Phase 4** Vertical slice → M1 | 🟡 **partly built early** | multi-step, delegation, `agent.test` and `execution.cancel` all exist; its real remainder is the island's I2 and the builder prototype |
| **Phases 5–11** | ⬜ not started | real workflows, approvals/tools/integrations, external agents, full workspace, full island, complete builder, hardening |

**The headline, and it has moved since 2026-11-17.** The backend can create, configure,
run, cancel, test and review agents and workflows. **The browser can now do all of that
too** — an agent can be created, edited, archived, restored, tested against a real model
and watched through its executions, and a workspace's credentials and model profiles can
be managed, without `curl`. What the browser still cannot do is see anything change
without a reload, and there is still no island on screen. **That is no longer for want
of a client.** `lib/realtime/` landed on 2026-12-03 - frames, store, ticket, socket,
bounded reconnection and a React provider, 125 tests - and the island's projector on
2026-12-04. Neither has a caller: nothing under `app/` mounts the provider, and no
scene draws the projector's output. The distance between those two facts is what step 8
has left.

**Corrected 2026-12-04.** The island page is on screen and reads the live stream:
connection state, node counts, placement count, and — for a member, once, when that
world has no placements — the body of `POST …/world/autolayout`. No scene draws the
projector. The other pages still change only on reload. The four island boxes stay
open.

---

## 2. What is done

### 2.1 Backend — 71 routes, twelve `v1` routers plus health

| Area | Routes | Notes |
|---|---|---|
| Identity | 2 | Supabase Auth client-side; the first `GET /v1/me` materialises the user and reports `needs_onboarding` |
| Workspaces and members | 9 | roles `viewer`→`owner`, one owner per workspace by partial unique index, promotion is a transfer in one transaction |
| Projects | 5 | |
| API keys | 4 | hashed, scoped (`ingest`, `full`), revoke and delete |
| Credentials | 5 | envelope encryption, AAD bound to workspace **and** credential id, rotate, revoke |
| Agents | 15 | list, create, read, patch, archive, restore, `test`, status history, runs, executions; model profiles CRUD |
| Workflows | 14 | connections and grants, workflows, versions, draft `GET`/`PUT`, `validate`, `publish`, `restore`, archive |
| Executions | 7 | run, list, read, cancel, and the step tree |
| Dispatch review | 2 | the queue at `viewer`, `resolve` at `admin` under `dispatch.resolve_review` |
| Ingest | 4 | events (partial success), heartbeat, logs, metrics |
| Self and meta | 2 | |
| Health | 2 | |

**Orchestration.** `advance()` is a pure decision function — no clock, no I/O, asserted
from its own syntax tree — and `services/executions.py` applies its decisions as one
transaction: event, state, outbox row. Dispatch rows are written from exactly one file,
enforced by a containment allow-list split by verb.

**Workers.** `agentworld-worker` and `agentworld-reaper` are real processes with `--once`
and continuous modes, outside the API lifespan. Claiming is `FOR UPDATE SKIP LOCKED` plus
a lease. `side_effect_started_at` is written **before** the outbound call, so an expired
lease can tell "never sent" from "might have landed": the first is retried, the second
becomes `needs_review` and waits for a human.

**Outbound security.** One guarded HTTP client: resolve, validate every resolved address,
pin the connection to a validated one, no redirects followed. Both IP families, the
metadata addresses and names, NAT64 and the short/hex/octal loopback forms are all
refused. `httpx` is confined to `infra/net/` by an import contract with one named Supabase
exemption.

**Event sourcing.** Append-only `events` with per-project `seq`, dedup keys, partitioning,
reducers with out-of-order tolerance, and the two properties that keep it honest:
refolding the stored log reproduces the state, and folding it creates **zero** dispatch
rows.

**Tests and enforcement.** 48 integration and 27 unit test files, 1,246 test functions;
8 import-linter contracts; schema and enum drift tests against a freshly migrated
database; an exhaustive role matrix with a non-vacuity guard; migrations applied from
scratch in CI. Three CI jobs — `api`, `web`, `compose` — and the compose job asserts the
application role cannot bypass RLS.

### 2.2 Web app — 13 pages

| Page | What it does |
|---|---|
| `/` | the one page that handles every session state: setup instructions, sign-in, a refused account, an API that is down, or the workspace |
| `/login` | Supabase sign-in, deep-link preservation, the rejected-token recovery path |
| `/auth/callback`, `/auth/signout` | code exchange; sign-out at the library's global scope, answering 303 |
| `/onboarding` | create the first workspace and project |
| `/w/{ws}` | project list |
| `/w/{ws}/keys` | mint and revoke API keys |
| `/w/{ws}/settings/credentials` | provider credentials: add, rotate, revoke, delete |
| `/w/{ws}/settings/model-profiles` | model profiles: create, re-point, delete |
| `/w/{ws}/p/{p}/agents` | the project's agents, archived included on request |
| `/w/{ws}/p/{p}/agents/new` | create an agent |
| `/w/{ws}/p/{p}/agents/{id}` | one agent: status, heartbeat, **a test panel**, executions, details, archive and restore |
| `/w/{ws}/p/{p}/agents/{id}/edit` | edit an agent |
| `/w/{ws}/p/{p}/executions/{id}` | one execution and what its steps did |
| `/w/{ws}/p/{p}/island` | live connection state, node counts and placement count; a member's empty world is laid out once. No scene |

Typed clients for tenancy, agents, credentials, model profiles, executions, the
realtime ticket and the island (`lib/api/world.ts`); a problem-details-aware fetch
wrapper; middleware that forwards the real return path so a deep link survives
sign-in; **759 tests across 39 files** with `tsc --noEmit` and `eslint .` clean.

> **Corrected 2026-12-04, gesture layer, after the island page.** The count in the
> sentence above is the page without `interpreter/` and `dispatch/`. Re-measured
> with both: **827 tests across 42 files**, still with `tsc --noEmit` and
> `eslint .` clean.

**Two module groups are built and reachable from no page**, which is why the page count
above has not moved:

- `lib/realtime/` (2026-12-03) - the WebSocket client: wire-frame parsing, the state
  store, a single-use ticket minted through a server action, reconnection with bounded
  backoff and jitter, and a `RealtimeProvider` over `useSyncExternalStore`. **125 tests
  in 6 files.** No page mounts it, so no page sees a delta yet.
- `world/types.ts` and `world/projector/` (2026-12-04) - the two pure projections,
  `projectBuild` and `projectLive`, with the status and building look-up tables.
  **26 tests in 2 files.** Nothing outside `world/` imports it. `world/interpreter/`,
  `world/dispatch/`, `world/phaser/` and `world/bridge/` do not exist, and Phaser is in
  no `package.json`.

  > **Corrected 2026-12-04, gesture layer.** `world/interpreter/` and
  > `world/dispatch/` now exist. `world/` is **94 tests in 5 files**. Nothing outside
  > it imports them. `world/scene/` and `world/bridge/` still do not exist, and neither
  > three.js nor Phaser is in any `package.json`. No island box is ticked.

**Corrected 2026-12-04.** The page count moved: the island page is the 13th, and it
mounts `RealtimeProvider`. The projector is still imported by nothing outside
`world/`. Auto-layout's first caller is that page, `autolayoutAction`, and a viewer
is not the one who calls it. The bullets above that say no page mounts the provider
describe the state before this page. The page does not import `interpreter/` or
`dispatch/`.

### 2.3 Infrastructure

Docker compose stack with Postgres, a health-gated startup, an application role that
cannot bypass RLS, Alembic migrations with a from-scratch CI check, and runner tasks for
every loop a developer needs (`npm run dev`, `test`, `lint`, `typecheck`, `verify`,
`api:worker`, `api:reaper`, `infra:up`).

---

## 3. What is not done

### 3.1 Phase 3, Track A — one item

> **Re-characterised 2026-11-20**; the first item closed on **2026-11-26**, the second on
> **2026-11-28** and the third on **2026-11-29**, leaving T8's `on_failure` and the
> fifth item below. The edition before that listed four items as though they were
> comparable. They are not: one was a week of work with no code and, until 2026-11-20, no
> acceptance criteria either; one is two days; and T8 turned out to be seven-ninths done
> once it was measured against its own criteria. Sizes below are the point of the list.

1. ~~**The event bus and the WebSocket gateway.**~~ **Done, 2026-11-26.**
   `infra/event_bus.py` holds `InProcessEventBus` and `RedisEventBus`; `api/ws/` holds the
   gateway, the frame builder and the publisher; `POST /v1/projects/{id}/ws-ticket` mints
   a 60-second single-use ticket at `viewer` through the new
   `Action.REALTIME_SUBSCRIBE`. **R1-R14 all pass**, each with a named test, including R13
   on two `uvicorn` processes over the `redis` bus (P4) - which the `api` CI job now
   starts Redis for. The four questions the approved design left open - where the
   publisher runs (P10.5), R11's operational replay window, where R13 runs in CI, and the
   snapshot's isolation level - are answered in
   `docs/proposals/2026-11-ecosystem-builder/21-M5-REALTIME-SPINE.md`. **It does not close
   the phase**: the items below and steps 7-9 remain.
2. ~~**The OpenAI-compatible provider (T13).**~~ **Done, 2026-11-28.**
   `infra/providers/` holds `base.py`, `anthropic.py`, `openai_compatible.py` and
   `registry.py`, and `registry.available()` serves `anthropic` and `openai`. The shared
   conformance suite exists: `tests/unit/test_provider_conformance.py`, parametrised over
   `provider_cases.CASES`, extracted from `test_providers.py` first so the second adapter
   could arrive as a case rather than as a file of new tests — which is what it did, in
   one new adapter plus one registry entry. Each provider's wire shape stays beside it.
   **T13's three ledger boxes are ticked; the live call is not one of them.** Nothing has
   reached a real OpenAI-compatible server, and a self-hosted one is unreachable in
   deployment while `EgressPolicy()` blocks loopback and RFC 1918 with nothing configuring
   otherwise (`workers/worker.py` says so itself).
3. ~~**T7a, the managed-agent turn loop.**~~ **Done 2026-11-29, one criterion amended.**
   `_managed_agent_turn` is a bounded loop carrying its messages. `DEFAULT_MAX_TURNS = 4`
   and a wall clock derived from the lease (`wall_clock_for`: lease − one call − 15s of
   margin, so 75s) each end a step with their own non-retryable error code, and
   `StepRunner` refuses a budget that cannot be reported inside the lease. Each turn's
   tokens and duration reach `metric_samples` through
   `TelemetryRepository.append_metrics`, in the transaction that appends the step event.
   **The metric criterion was amended rather than implemented**: it asked for
   `metric.recorded`, and `metric` is not a namespace the reducers dispatch on, so that
   event could only ever have appended a row to `events` — which
   `TelemetryRepository`'s docstring states as a decision. **What the loop cannot do
   yet:** turn twice. It continues only when a model answers `tool_use`, and no tool is
   offered, so the budgets are enforced and tested rather than exercised; `tool.denied`
   and a managed agent's run trace both wait on a `runs` row nothing creates for a managed
   dispatch - not on a `SubjectKind.RUN` subject, which the taxonomy does not require
   (corrected 2026-11-29). **T7's three tool criteria are no longer here:** they became
   T7b in Phase 3a with T10 (P2), because a managed agent is offered no tool - nothing
   builds a `ToolDefinition`. **T7b's first criterion is met as of 2026-11-29**: a
   call-time grant gate, re-read per tool per turn, over a call nothing can execute.
4. **T8 — eight of nine met, the ninth moved to T11; nothing left in Phase 3.** Retries,
   the classification gate, bounded jittered backoff, uncertain outcomes and the review
   queue are all built and all ticked in `08-PHASE-3-READINESS.md`, each naming its test.
   Two criteria were amended there rather than implemented — the human-retry idempotency
   token (P1) and the consequential `max_attempts` default (P7) — and the step-timeout
   criterion moved to T11 (P5). **`workflow_steps.on_failure` got its reader on
   2026-11-30**: the authored policy is carried off the graph, `validate` refuses anything
   but `fail` at publish and again at decision time, and publishing projects the validated
   value onto the frozen row. `_settle` is unchanged, because with one legal value its
   unconditional "a failed step ends the execution" *is* the policy. `continue` and
   `route` are Phase 5's (P6). Two limits are recorded at the box: the execution's
   terminal status lands on the following advance, the reconciler's in deployment, and the
   reaper's own `dead` branch still resolves nothing - unreachable until Phase 3a gives a
   dispatch `max_attempts = 1`.

**A fifth item the earlier list omitted.** `08-PHASE-3-READINESS.md`'s T6 criterion *"a
worker that needs longer extends its own lease rather than taking a long one"* is open:
there is no `extend` or `renew` on a dispatch claim anywhere in `services/dispatch.py` or
`repositories/dispatches.py`. Small, and it belongs to a task otherwise closed, which is
exactly how it went unlisted.

### 3.2 Phase 3, Track B — started, rendering nothing

**The pure half exists and the visible half does not.** `apps/web/lib/realtime/` landed
on 2026-12-03 and `apps/web/world/` grew `types.ts` and `projector/` on 2026-12-04 — the
two projections, the status and building tables, 151 tests between the two module groups.
**Neither is reachable**: no page constructs `RealtimeProvider`, nothing outside `world/`
imports the projector, and `interpreter/`, `dispatch/`, `phaser/` and `bridge/` do not
exist. Phaser and Zustand are still in no `package.json` — Zustand deliberately, since
the store is plain copy-on-write state read through `useSyncExternalStore`. Two of the
four tables — `world_layouts` and `world_nodes` — gained a read endpoint on 2026-12-01,
step 7's `GET /v1/projects/{id}/world`, and a writer on 2026-12-02,
`POST /v1/projects/{id}/world/autolayout` at `member`; `world_districts` and
`world_routes` have neither. **The read still answers `null` and `[]` for every project
that exists**, because the auto-layout is invoked by a client and no client calls it yet —
the island has to, at the point where it initialises a project's view, and has to do so
without attempting the write for a `viewer`, who may read an island and may not lay one
out.

> **Noted 2026-12-04, gesture layer.** `interpreter/` and `dispatch/` now exist and
> no page calls them. The two module groups are 125 realtime tests plus 94 world
> tests. `scene/` and `bridge/` do not exist. `invokeAutolayout` returns `forbidden`
> without calling when `can.arrange` is false. No box ticked.

**Corrected 2026-12-04.** That caller exists. `/w/{ws}/p/{p}/island` mounts
`RealtimeProvider` (the project layout does not) and calls auto-layout once when the
viewer may arrange and the snapshot has no placements. The panel shows the stream's
world, covered by the response until the next snapshot or a resync. It draws no
buildings, so the four boxes stay open. The call is `autolayoutAction`, not
`invokeAutolayout`.

**What has changed here since 2026-11-17 is the "minimal pages" half, which is now
closed.** The agent form, the edit page and the execution detail page all exist, so the
sentence that used to stand here — an agent cannot be created or configured without
`curl` — is no longer true.

### 3.3 Everything after

Phase 3a (approvals, MCP tool execution, dispatchable agents), the rest of Phase 4, and
Phases 5–11. Nothing in them has started.

---

## 4. Open gaps and risks

**Reliability**

- **Stalled executions.** Settling or resolving a dispatch commits in one transaction;
  `advance_once` runs in a second, because it decides from committed state. A process that
  dies between them leaves an execution complete, consistent and **stalled**. T6c narrows
  this to "somebody comes back within the sweep interval plus the grace period"; it is not
  closed.
- **`needs_review` is terminal without a human.** A lease that expires mid-flight is never
  retried automatically — by design, because nobody knows whether the effect landed.
  `POST .../dispatches/{id}/resolve` is the only way out, at `admin`, with a mandatory
  note.

**Capability**

- `tool_call` steps cannot be published: the check constraint needs a `tool_id` and there
  is no `tools` table until Phase 6. `advance()`'s tool_call branch is tested and
  unreachable from a published workflow.
- Consequential external actions are **refused at publish**, not gated, until Phase 3a
  replaces the refusal with an approval.

**Security, stated honestly**

- Prompt injection choosing an *allowed* destination is not solved. The guarded client
  stops an agent reaching an internal address; it does not stop a malicious document
  telling an agent to POST to an attacker's public URL. The mitigations are a **gate on
  Phase 6**, including an adversarial test that asserts the exfiltration *succeeds*, so
  the limitation lives in CI rather than in memory.

**Web**

- **No `.tsx` file is under test.** Vitest runs in `node` with no jsdom, so page markup is
  covered by live probes and comments only. Anything whose correctness must be *asserted*
  belongs in a pure `.ts` module — which is why the redirect decisions live in
  `lib/auth/destination.ts` and the agent-test panel's decisions in
  `lib/agents/test-panel.ts`. **This is a standing decision, not a defect to fix in
  passing:** adding jsdom and a Testing Library is a dependency choice with its own cost,
  and it has been declined each time it came up.
- **The G8 import boundary is enforced for two directories, not for `world/`.** The
  three `no-restricted-imports` blocks in `apps/web/eslint.config.mjs` cover everything
  outside `world/` (no Phaser), `world/projector/**` and `world/interpreter/**`. Three
  gaps are known and deliberate rather than fixed: nothing stops `world/types.ts`
  importing `@/lib/api/**` again, which is why its `AgentStatus` is a local union with a
  both-directions typecheck in `world/types.test.ts` instead of an import; the
  projector's glob is `**/*.ts`, so a `.tsx` file there is bound by nothing, since the
  quarantine block ignores `world/**` wholesale; and "`dispatch/` is the only layer that
  fetches" is unenforced for `world/phaser/`, `world/bridge/` and `world/types.ts`.
  Each was measured with a planted import rather than assumed.

  > **Noted 2026-12-04, gesture layer.** Two further blocks cover `world/dispatch/**`
  > (`@/lib/api/*`, `next/*`, `app/`) and `world/bridge/**` (`next/*`). A planted
  > import of each failed lint and was deleted, including a type-only `@/lib/api`
  > import and a relative `../../app/actions` import. A bare `fetch` is still not
  > restricted. `world/types.ts` can still import `@/lib/api/**`. The projector glob
  > is still `**/*.ts`. The missing visual directory in the sentence above is
  > `world/scene/`.
- The agent test panel spends real money on a real provider, and its duplicate-submit
  protection is a convenience rather than a guarantee: `POST .../agents/{id}/test` has no
  idempotency key and no rate limit, so two requests are two executions and two charges.

**Closed on 2026-11-19**, and listed only so that a reader of the previous edition does not
go looking: the 403 reported as `api-unreachable`, the raw `"1 field(s) failed validation"`
on a malformed id, the client-side copy of the liveness rule, the untested `outcomeOf`
agent branch, the unasserted bearer token, the `{}` passed as `nextConfig`, and the stale
`.pill--warn` comment. Each now has a test that fails if it comes back.

---

## 5. The roadmap from here

### Next steps, in order

> **Renumbered 2026-11-20** to match the ten steps in §6, which is the sequence that
> actually closes the phase. The previous edition's N1 and N2 — the agent pages and the
> execution detail page — are done; its ledger reconciliation step is now step 10, and
> the three island boxes it omitted are step 8.

| | Step | Size | Done when |
|---|---|---|---|
| **1** | Settle the realtime architecture decisions | done — P3-P8 | the seven questions the gateway cannot be written without are answered and recorded |
| **2** | Write the gateway's acceptance criteria | done — R1-R14 | the largest open item in the phase can be ticked at all |
| **3** | The realtime spine: event bus, `ws-ticket`, gateway | done — 2026-11-26 | R1-R14 pass, including R13 on two processes over the `redis` bus |
| **4** | T13: extract the conformance suite, add the OpenAI-compatible provider | done — 2026-11-28 | its three boxes are ticked, each naming its test: one parametrised suite over both, no import outside `infra/providers/`, and one published workflow run through both. **The live call is step 9's, not this step's** |
| **5** | T7a: the turn loop, `max_turns`, the wall clock, metric emission | done — 2026-11-29 | both budgets terminate a step independently, each with its own error code, and every turn's tokens and duration reach `metric_samples` through `append_metrics` — not through `metric.recorded`, which folds into nothing, so that criterion was amended. **The loop cannot turn twice until a tool is offered** (T7b/T10): the budgets are enforced and tested, not exercised |
| **6** | T8: `on_failure = 'fail'` | done — 2026-11-30 | the policy is read off the graph, refused by `validate` unless it is `fail` (at publish and at decision time), and projected onto `workflow_steps`; `_settle` is unchanged, because one legal value makes its unconditional rule the policy. `continue` and `route` are Phase 5's |
| **7** | The `world/nodes` read API | done — 2026-12-01 | placements and the layout are readable at `viewer`, and `test_world_separation.py` still passes. `GET /v1/projects/{project_id}/world` at viewer+, and the realtime snapshot's `world` key now carries that step's own view model rather than a literal. **It ticked no ledger box** — step 7 is a step here, not one of Phase 3's 38 — and **it still answers `null` and `[]` in any deployment**: step 8 gave those two tables a writer on 2026-12-02, but the writer is a route a client calls and no client calls it yet. **Corrected 2026-12-04:** the island page is that client, for a member, once, when the snapshot has no placements |
| **8** | Island skeleton I1 | ~1 week | the four island boxes pass: real agents from `world_nodes`, status equal to the REST view and arriving as a delta, `offline` shuttered, and `world/phaser/` deletable with both suites green. **Needed 3 and 7; both done, and the rows it needed got a writer on 2026-12-02.** `POST /v1/projects/{project_id}/world/autolayout` at `member` is the route `03-API-AND-FRONTEND.md` §5's Island API table specifies, and it is the first production write path to a `world_*` table: it takes the project's `world_layouts` row `FOR UPDATE` as a per-project lock, gives every agent without a node a free tile row-major in agent-id order, leaves a person's own placement alone, and returns the same body the read does. **The scope decision this row used to open on is settled** — the writer is that dedicated endpoint, and nothing places a node when an agent registers. **It ticked none of the four boxes, which are all frontend.** Two of the pieces they need have since landed - the realtime client on 2026-12-03 and `world/types.ts` plus `projector/` on 2026-12-04 - and **still open are** `interpreter/`, `dispatch/`, `phaser/` and `bridge/`, a page that mounts `RealtimeProvider` (nothing does), the island's two pages, the G8 deletion gate — and a caller for the route, which the island must issue where it initialises a project's view, and must not issue for a `viewer`, who may read an island and not lay one out. **Corrected 2026-12-04:** one island page now mounts the provider and is that caller, once, for a member on an empty snapshot. Still open: the scene, the inspector, `interpreter/`, `dispatch/`, `bridge/`, and the four boxes |
| **9** | The live provider smoke run | minutes once a key exists, plus a decision | `scripts/live_provider_smoke.py` passes against the real API. Needs an `ANTHROPIC_API_KEY`, not code — but the criterion also says *"writes a run trace"*, and a managed dispatch has no `SubjectKind.RUN` subject to emit `run.*` against, so that half needs a protocol decision rather than a key. **Two providers now, and the script covers one**: it builds `anthropic.SLUG`, so a live call through the OpenAI-compatible adapter needs a key *and* a few lines. A self-hosted target needs more than a key — `EgressPolicy()` blocks loopback and RFC 1918 and has no setting wired to allow them |
| **10** | Reconcile the ledger and declare Phase 3 closed | ~½ session | all 38 boxes are ticked or recorded as wrong, with a named test each |

> **Step 8, noted 2026-12-04, gesture layer, after the island page.** The cell
> above lists `interpreter/` and `dispatch/` as open, and its own correction
> records the page. The pure modules landed the same day and tick nothing. The
> page mounts the provider and calls auto-layout. Still open: `scene/`, `bridge/`,
> the inspector, and the four boxes. The count stays 33 of 38.

**Why this order.** The spine comes before the island because the island's statuses are
specified to come from live deltas, and building the island first builds that feed twice.
T13 is independent of everything. Step 9 needs a person with a key and can happen at any
point. **The spine alone does not close the phase** — steps 3 and 4 still leave the four
island boxes and the live call open, which is what the previous edition of §6 got wrong.
Step 3 landing on 2026-11-26 is that sentence being right rather than wrong: the largest
open item in the phase is closed and six steps are still open behind it.

### After that

| Phase | What it adds | Watch for |
|---|---|---|
| **3a** | approvals, MCP tool execution, dispatchable agents | replaces the publish-time refusal of consequential work with a gate; `RequestApproval` is the decision `advance()` deliberately does not yet emit |
| **4 → M1** | the vertical slice: a described ecosystem proposed, created, run and watched | most of its Track A exists; the remainder is the island's I2 and the builder prototype, and I2 needs I1 |
| **5** | real workflows: branches, joins, retries at policy | |
| **6 → M2** | approvals, tools, integrations | the injection mitigations are a gate on this phase, not a later audit |
| **7 → M3** | external agents and triggers | `DispatchKind.agent_task_offer` and the claim/poll shape already exist |
| **8** | the full workspace | |
| **9 → M4** | the full island | the gate: can the island be deleted without one backend test changing? |
| **10 → M5** | the complete builder — **the MVP** | |
| **11 → M6** | hardening and launch | |

### Three questions still open from the proposal

| | Question | Default | Needed by |
|---|---|---|---|
| O1 | First real integration: Slack or Gmail? | Slack | Phase 6 |
| O2 | MCP as the primary tool mechanism? | Yes | Phase 6 |
| O3 | Polish the plain workspace before the island? | Yes | Phase 8 |

---

## 6. What closes Phase 3, and what does not

Phase 3 is T0–T8 and T13. Its ledger carries **38 boxes** after the 2026-11-20
reconciliation — the original 17, plus R1-R14 for the gateway, six for T7a/T8/T13, and
one tightening the island's status claim. **33 are ticked**: 13 at that
reconciliation, R1-R14 on 2026-11-26 when the realtime spine landed, T13's three on
2026-11-28 when the second provider did, T7a's two on 2026-11-29 when the turn loop did —
one of those amended, which is recorded at the box rather than counted as met on its
original wording — and T8's `on_failure` on 2026-11-30.

**Closing the phase means closing the 5 that remain**, and four of them are Track B. The
previous edition of this section said
*"to declare Phase 3 complete: N2 → N3 → N4, then N1"*, which was wrong: completing all
four of those leaves the island boxes untouched, so the ledger still could not be ticked.
The sequence in §5 is the corrected one.

**The spine is necessary and not sufficient**, and 2026-11-26 is where that sentence
earned itself: the largest open item in the phase closed and eleven boxes were still open
behind it. Step 4 closed T13's three on 2026-11-28 and left eight; step 5 closed T7a's
two on 2026-11-29 and left six; step 6 closed T8's on 2026-11-30 and left five. **Step 7
closed none, and that is the point of it being a step and not a box**: it landed the
`world/nodes` read API on 2026-12-01 so that step 8 can tick four. **Step 8's backend
slice closed none either**: the auto-layout endpoint on 2026-12-02 is the writer those
four boxes were waiting on, and every one of them is a claim about what the island
renders, so the count stayed at 33 of 38 for want of a Track B. **Track B's first two
slices then landed and the count still stands at 33 of 38**: the realtime client on
2026-12-03 and the projector on 2026-12-04 are logic, unit-tested and mounted nowhere,
and a box about what renders cannot be ticked by a module no page constructs. Step 9 needs a person with
an API key and a decision about the run trace a managed agent cannot yet write.

**Corrected 2026-12-04.** The island page now constructs the provider. It shows counts
from the stream and calls auto-layout once for a member on an empty world. A box about
what renders is still not ticked by a panel that draws no buildings, so the count stays
33 of 38.

**No criterion carries into Phase 4 (P8).** Four of Phase 4's own acceptance criteria
depend on live deltas — *"every status change arriving over the WebSocket from a real
folded event"*, the applied objects appearing *"without a reload"*, and both status
transitions being *"visible live"*. Carrying the spine forward would make Phase 4
unclosable too, so Phase 4 begins when Phase 3's ledger is closed and not before.
