# AGENTS.md

The brief every agent reads before changing AgentWorld. One task, your own branch, one
pull request. Code wins over this file when they disagree; say so in the PR.

## Product

AgentWorld is a multi-tenant platform for orchestrating AI agents: workflows and versions,
executions, a dispatch outbox, model profiles and provider credentials, on an event-sourced
core. On 2026-11-01 the product pivoted from monitoring (agents reporting events and tasks)
to orchestration. Anything written before that date describes a product that no longer
exists. The `tasks` tables are still in the database and no endpoint serves them.

The differentiator is the island. It is a 3D world: each agent is a building with a
character, a workflow is a factory, a connection is a road, and every animation traces to
a real backend event. Nothing on the island is simulated. The island is a pure projection
of domain state (goal G8). Deleting the visual layer changes no backend behaviour and
breaks no test outside `apps/web/world/`.

The owner's goal is that this 3D island becomes the main interface: the place where he
creates, integrates, manages and watches agents work. The Next.js pages in `apps/web` are
scaffolding that proves the backend. They stay as inspector panels and are absorbed into
the island as the island learns to do what they do. Until it can, the page remains.

`apps/api` (Python 3.12, FastAPI, Postgres 16, Redis 7) and `apps/web` (Next.js App Router,
TypeScript) share no runtime code and no generated client.

## Repo map

```
apps/api/src/agentworld/
  domain/          entities, enums, policy, reducers, protocol — framework-free
  repositories/    the only layer that speaks SQL
  services/        orchestration; calls repositories, never SQL
  api/             FastAPI routers (v1/, ws/), schemas, deps; mounted in main.py
  adapters/        payload translation; never touches persistence
  infra/           auth, net, providers, secrets, the database, the event bus
  workers/         the dispatch worker and the reaper
apps/api/migrations/   Alembic chain, applied from scratch in CI
apps/api/tests/        unit/ and integration/
apps/web/
  app/             pages, layouts, and app/actions.ts (every mutation)
  lib/             hand-written clients and the pure rules the pages render
  world/           the island: types, projector, and later interpreter, dispatch, scene, bridge
  tests/           vitest, all .ts
  middleware.ts    refreshes the Supabase cookie
docs/STATUS.md     measured state
docs/proposals/2026-11-ecosystem-builder/   the ledger and the per-task specs
docs/agents/       the retired five-bot prompts, kept as history
infra/compose/     Postgres 16, Redis 7, and the application-role init script
scripts/api.py     resolves apps/api/.venv and runs the API tasks
.github/workflows/ci.yml   the gates. Not `npm run verify`.
```

The root `package.json` declares workspaces `apps/web` and `packages/sdk-typescript`.
Only `apps/web` is in the tree. API tasks go through `npm run api:*`, which calls
`python scripts/api.py`. That script finds the
venv. A bare `python` on a fresh Ubuntu image is often missing; `.cursor/install.sh` links
`python3.12` onto `/usr/local/bin/python`.

**No codegen.** `apps/web/lib/api/` is hand-written. `lib/api/generated/**` is gitignored
and absent. A backend response-shape change, a new route, a new role requirement or a new
enum member is a contract change: name it in the PR, and edit the matching types in
`apps/web/lib/api` by hand. Nothing will catch the drift for you.

## Five invariants

Do not weaken these. A failing gate is the design talking.

1. **Event sourcing and replay.** State is folded from `events` by `domain/reducers/`.
   `events.seq` is per project and is the single cursor for both execution and definition
   deltas. A definition change is recorded in the same transaction as the mutation it
   describes, and published only after that commit.
2. **Two auth planes, never mixed.** Supabase JWT for the control plane, API keys for the
   ingest plane. A `SystemPrincipal` is refused for every control-plane action.
3. **`domain/policy.py` and Postgres RLS.** Authorization is `Action` → minimum
   `MemberRole`. `viewer` is the lowest, so an action set to `VIEWER` cannot 403 a member.
   Tenancy is also RLS on the non-superuser role `agentworld_app`. The application connects
   as that role; migrations connect as the owner. A superuser bypasses RLS, `FORCE`
   included, and the isolation tests would pass without the database doing anything.
4. **An `audit_log` row in the same transaction** as every domain mutation. The application
   role holds `SELECT, INSERT` on `audit_log` and nothing else. **Presentation writes are
   the deliberate exception:** an island write appends no `events` row and no `audit_log`
   row. That absence is an acceptance criterion (`repositories/world.py`). Dragging a
   building is not a domain event.
5. **Enforced layering.** Eight import-linter contracts in `apps/api/pyproject.toml`
   (dependencies inward, domain framework-free and provider-free, domain free of
   infrastructure, adapters never touch persistence, provider SDKs inside
   `infra/providers`, outbound HTTP through `infra/net`, credential ciphertext only in
   `infra/secrets`, only repositories speak SQL). On the web, the `no-restricted-imports`
   blocks in `apps/web/eslint.config.mjs` are the same kind of gate. **Never add an
   ignore, never narrow a glob, never weaken a contract** to make an import legal. If the
   import is genuinely right, that is a decision to record, not a quiet edit.

Run `lint-imports`, not `python -m importlinter.cli`. The module path exits 0 without
evaluating a contract.

## Realtime

`api/ws/frames.py` is the contract for what the socket serves. `lib/realtime/` parses and
folds it. No page mounts `RealtimeProvider` yet.

- **One `events` row can yield several frames on one cursor.** Never dedupe frames by
  cursor. Raw events are deduped by id.
- **Replay is strictly `seq > cursor`.** Resume at `cursor - 1`. Resuming at the last
  seen cursor drops the remaining frames of a row that produced several.
- **The snapshot is not a superset of state.** Executions are capped at 50, steps are
  absent, and `integrations` / `approvals` arrive empty. Never read that absence as
  deletion. Connections are the one collection the snapshot replaces outright.
- A ticket is single-use and lives 60 seconds. Mint one per connection attempt.
- `401`, `403` and `404` are fatal. Everything else gets bounded exponential backoff with
  jitter. Inject the clock and the scheduler. No fake timers.

## Web

**No access token ever reaches browser code.** A client component never receives the
Supabase access token. Reads happen in server components through `readSession()` /
`requireSession()`. Every mutation is a server action in `app/actions.ts` returning
`ActionResult<T>` (`failure(error)` on an `ApiError`). `lib/` and `world/` never import
`app/`. A module that needs an action takes it as an argument, the way `mint` is passed
into the realtime client.

`apiFetch` and `ApiError` parse RFC 9457 problem documents.

**Vitest runs in `node`, with no jsdom and no Testing Library.** No `.tsx` file is under
test. That is a standing decision. Anything whose correctness must be asserted lives in a
pure `.ts` module; the component is a thin shell. Precedents: `lib/auth/destination.ts`,
`lib/agents/presentation.ts`, `lib/agents/test-panel.ts`. Status words come from
`statusLabel` in `lib/agents/presentation.ts` and nowhere else.

`tsconfig` is `strict`, with `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` and
`noUnusedLocals`. No `any`. No unchecked assertion without validation behind it. No
Prettier. Keep lines at or under 100 columns. No new dependency without a recorded
decision. State is `useState`, `useTransition` and `useSyncExternalStore`. There is no
Zustand and no TanStack Query.

## Which document to trust

When they disagree, trust them in this order:

1. **The code**, including the tests and `apps/api/pyproject.toml` / `eslint.config.mjs`.
2. **`docs/STATUS.md`** — measured state. Phase table, what is built, what is not.
3. **The ledger.**
   - `docs/proposals/2026-11-ecosystem-builder/04-ROADMAP-AND-MVP.md` — phases and boxes.
   - `03-API-AND-FRONTEND.md` **section 5** — the island contract. Not §6 of
     `docs/01-ARCHITECTURE.md` (one `project()`, a `world_placements` table; both are gone).
   - `07-DECISION-RECORD.md` — P1 onward. P16 (2026-12-04) is the renderer.
4. **History. Do not update their bodies.** `docs/01-ARCHITECTURE.md` through
   `docs/05-ROADMAP.md`, `00-GAP-ANALYSIS.md`, and `08-PHASE-3-READINESS.md`. Annotate at
   most, and only when a task is about that annotation. Banners on `docs/01`–`05` have
   been wrong before; the bodies stay history.

Anything dated before 2026-11-01 describes a product that no longer exists. A dated claim
that has become false gets a dated follow-up under it (`**Corrected <date>**`,
`**Narrowed <date>**`, `**Still true on <date>, with …**`). Do not rewrite the sentence
it corrects.

## Workflow

One task per agent. Your own branch off `main`, named `cursor/<descriptive-name>-<suffix>`
as the run requires. One small pull request against `main`. Stay inside the task. An
out-of-scope finding goes in the PR's NOTES, not into a drive-by edit.

Never push to `main`. Never force-push. Do not merge.

CI gates the PR. The owner, or his assistant, squash-merges, so `main` stays linear.
There is no Release bot and no single docs owner. `docs/agents/` is the retired five-bot
model; the banner there says so. Do not follow its ownership table or its "only Release
commits" rule.

## Gates before opening a PR

These are the commands in `.github/workflows/ci.yml`. Run them. `npm run verify` is **not**
CI: it does not run the web tests, does not run the web build, does not run the compose
job, and does not set `AGENTWORLD_REQUIRE_INTEGRATION=1`, so a green `verify` can hide a
skipped integration suite.

The API job exports:

```
DATABASE_URL=postgresql+asyncpg://agentworld_app:app@localhost:5432/agentworld
MIGRATION_DATABASE_URL=postgresql+asyncpg://agentworld:dev@localhost:5432/agentworld
REDIS_URL=redis://localhost:6379/0
AGENTWORLD_REQUIRE_INTEGRATION=1
```

Postgres 16 and Redis 7 have to be up first (`docker compose -f infra/compose/docker-compose.yml up -d --wait postgres redis` on CI). Then, from `apps/api`:

```
ruff check .
ruff format --check .
mypy src
lint-imports
alembic upgrade head
pytest --cov --cov-report=term-missing
```

`npm run api:lint` is the first four. `npm run api:test` is pytest, but you must export
`AGENTWORLD_REQUIRE_INTEGRATION=1` yourself or the integration tests skip.

The web job, from the repo root, after `npm ci --no-audit --no-fund`:

```
npm run lint --workspace apps/web
npm run typecheck --workspace apps/web
npm run test --workspace apps/web
npm run build --workspace apps/web
```

The compose job is the third CI job: `docker compose -f infra/compose/docker-compose.yml up -d --wait`, then a check that `agentworld_app` exists and is not a superuser and cannot bypass RLS.

On a cloud agent, `.cursor/install.sh` installs the venv and the web workspace, and
`.cursor/start.sh` starts Postgres and Redis (Compose when Docker is up, otherwise native
packages), applies `infra/compose/postgres-init/01-app-role.sql` on the native path,
writes the three URLs to `/etc/profile.d/agentworld.sh`, copies `.env.example` to `.env`
when `.env` is absent, and runs `alembic upgrade head`. Source the profile script if your
shell does not already have the variables. `.env` is gitignored.

## Ledger

A PR that ticks an acceptance box updates `docs/STATUS.md` and the box in the same PR,
names the test that fails if the behaviour regresses, dates the note, and annotates
rather than rewrites. **Never tick a box without naming that test.** A box may also be
recorded as mis-specified, with the reasoning (the ledger has done this: P1, P7).

A PR that ticks nothing says so in a LEDGER section. This file's own PR ticks nothing.

Phase 3's count, when last measured, was 33 of 38. Do not change an "N of 38" unless you
ticked or unticked a box, and then change every copy. Measure the number; do not remember
it from this paragraph.

## PR description

Use this shape:

```
CHANGED   path  (+n/-n)
ADDED     path

CHECKS    <command>  PASS  (<counts>)
          <command>  PASS

LEDGER    no box ticked — <why>
          or: ticked <box> — <test file>::<test name>

NOTES     out-of-scope findings, open decisions, anything you could not run
```

`CHECKS` carries counts: passed, failed, skipped. A skip under
`AGENTWORLD_REQUIRE_INTEGRATION=1` is a failure, not a pass.

## Backend

Own `apps/api/` when that is the task. The layering above is the whole architecture.
Migrations live in `apps/api/migrations/`. A Postgres enum gains a member with
`ALTER TYPE … ADD VALUE IF NOT EXISTS`; it is not recreated. Never edit a migration that
has been applied. A new table ships with its RLS policy and its tenancy test.

Integration tests skip when Postgres or Redis is missing unless
`AGENTWORLD_REQUIRE_INTEGRATION=1`. A green suite that skipped them has told you almost
nothing. `mypy` is strict. `ruff format --check` is a gate.

You may not add a column that mirrors execution state onto a `world_*` table, and nothing
in a reducer, a dispatch or `advance()` may touch the island's repository. Count routers
in `main.py` rather than trusting a document. Read `domain/policy.py` before assuming a
role. Where `docs/03-API.md` §6 and `api/ws/frames.py` disagree, the code is the contract.

## Web

Own `apps/web/app/`, `lib/`, `tests/`, `middleware.ts` and the web config when that is
the task. `eslint.config.mjs` is web configuration; its `no-restricted-imports` blocks
are not yours to relax. The import direction is `app/` → `world/`, never the reverse.

Three concerns in `lib/realtime/` are raised and not decided. Do not silently fix them:
`useRealtime` re-renders on snapshot changes; the store's `executions` and `steps` maps
grow without a cap (only the raw-event ring is capped, at 200); `mintStreamTicketAction`
redirects to `/` when the API is unreachable, which can navigate a user away from the
island mid-reconnect.

## Island

Own `apps/web/world/` and the island's pages when that is the task. The contract is §5
of `03-API-AND-FRONTEND.md`, as amended by P15 and P16.

```
world/
  types.ts        vocabulary: inputs, WorldState, intents
  projector/      projectBuild, projectLive, rules     (pure: no React, no renderer, no fetch)
  interpreter/    interpret(gesture, context) -> Intent[]   (pure, same restrictions)
  dispatch/       Intent -> control-plane call          (the ONLY layer that fetches)
  scene/          three.js scene, camera, lights, buildings (quarantined)
  bridge/         React mount, one subscription, no React re-render per frame
```

`projector/` and `types.ts` exist. `interpreter/`, `dispatch/`, `scene/` and `bridge/`
do not. **The renderer is three.js via `@react-three/fiber` and `@react-three/drei`, not
Phaser** (P16, 2026-12-04). The quarantined directory is `world/scene/`. Phaser stays
banned. Neither library is a dependency yet; this decision did not add them. `Gesture`,
`WorldContext` and `Intent` are named in §5 and not defined. Designing them is the
interpreter slice, and their shape is the owner's call.

> **Settled 2026-12-04, gesture layer.** `world/interpreter/` and `world/dispatch/`
> exist. There is still no scene and no bridge, and neither three.js package is a
> dependency. The tree line that says dispatch is `Intent -> control-plane call`
> and the only layer that fetches is superseded: dispatch is `Intent -> Effect`,
> it imports no API client, and it is the only layer that invokes a world
> mutation, through an action the page injects. The shapes live in
> `world/types.ts`. §5's amendment of the same day is the contract.

`projectLive(definition, layout)` takes two arguments, not §5's four (P15). At I1 an
agent's `status` is folded onto the agent. A lapsed heartbeat is `liveness: stale`, not
`offline`. `building_kind` is the agent's unvalidated `agents.kind`; an unknown value
renders the fallback building (`workshop`). Nothing is filtered out of the projection:
not an orphan, not an archived agent, not a `hidden` node. Never colour alone. Counts
come from `execution_steps`, not from a timer.

The auto-layout route is `POST /v1/projects/{id}/world/autolayout` at member+. The read
returns nulls and empty lists until something calls it. A `viewer` may read an island and
must not attempt the layout.

### Scope I1

Real agents from `world_nodes` as buildings. Click → `OpenInspector` → the real agent
form, not an island-specific one. Status as a tint and a badge from live WebSocket
deltas. A Build/Live toggle. Walk cycles, crates, smoke, the town-hall bell and the rest
of the animation table are Phase 9.

The four Phase 3 island boxes, all still open, all claims about what a user sees:

1. The island displays real agents and opens the real configuration form. **No mock data
   path exists** under `apps/web/world/` — a source search that excludes `*.test.ts`.
2. Each rendered status equals the REST view for that agent, and a change arrives as a
   delta with no reload.
3. An agent going `offline` stays visible and renders shuttered.
4. Deleting `world/scene/` leaves the backend suite and the non-world web suite green.
   The ledger line still says `world/phaser/`; P16 annotates it. The directory does not
   exist yet, so the gate is not testable.

### What may cross from the prototype

The owner has a separate prototype, `agentworld-island` (three.js 0.187, React Three
Fiber 9.8, drei 10.7). When a task is the scene, these may be lifted: the scene, the
camera, the lights, the procedural buildings, the materials, the raycast, and the grid
maths.

These may not: its data path, its fixtures, its layout JSON or other persistence, its
editor or context state model, and any fetching outside `world/dispatch/**`. No mock data
path may exist under `apps/web/world/`. That is acceptance box 1, not a preference.

## Open decisions

Ask. Do not invent an answer. These were unresolved as of the island prompt
(`docs/agents/03-ISLAND.md`, 2026-12-04). The note under the list says which the
gesture layer settled. Raise one that note still leaves open, and stop.

1. The shape of `Gesture`, `WorldContext` and `Intent`.
2. What `OpenInspector` resolves to. §5's gesture row says "opens the panel — no call",
   while `dispatch/` is defined as "Intent → control-plane call". Either an Intent is not
   always a call, or `OpenInspector` is not one.
3. Whether `interpret` branches on mode at I1. I1 says Live is read-only; §5's legibility
   section says clicking any building opens a panel, unqualified.
4. Whether `WorldContext` carries the viewer's role, so a `viewer` is not offered a drag
   the API would refuse. If it does, that is UX suppression only. The API is the authority.
5. I1's "Build allows select and move" contradicts I2's "Move objects", and
   `PUT /v1/projects/{id}/world/nodes/{kind}/{node_id}` does not exist to dispatch to.
6. `CreateAgent` is a create plus a placement. The second call needs an id that exists
   only after the first. A pure `Intent[]` cannot carry that. An I2 problem.
7. Where a world write's result lands. A `world_*` write appends no `events` row, so
   nothing arrives over the socket. The HTTP response is the only answer. The interpreter
   must not apply it to the island either way.
8. How a world write is issued. §5 permits `world/dispatch/**` to import `@/lib/api`. The
   app's rule is that a browser mutation goes through a server action, and `world/` cannot
   import `app/`. The likely shape is an action in `app/actions.ts` passed in as an
   argument, the way `mint` already is.
9. Which page mounts `RealtimeProvider`. Nothing does. The island's own page and a shared
   layout are different owners.

> **Settled 2026-12-04, gesture layer** (owner-approved). 1, 2, 3 and 8 are
> decided, 4 is decided as `can` rather than the raw role, and 5 is decided for
> I1. The shapes are in `world/types.ts`. `OpenInspector` is a ui effect, not a
> call. A pick opens the inspector in both modes. A move is emitted only in
> Build when `can.arrange` and the tile is placeable, and dispatch answers it
> `not_available` until the move route exists. `can` is UX suppression only.
> A world write is an injected action. 6 and 9 stay open. 7 stays open on where
> the caller applies the result: dispatch returns the `WorldActionResult` and
> does not fold it into the projection.

The three realtime concerns in the Web section are also open.

The prototype question is not open. What may cross is listed above.

## Verify, don't trust

Plant the violation and watch the gate fail. A passing suite is not evidence that a test
checks what you think. Perturb the type and watch `tsc` fail. Remove the mechanism and
watch the test go red. A test whose docstring admits it would pass without the mechanism
it is named for is not evidence for that mechanism.

`npx eslint world` from the repository root matches nothing and exits 0. Run it from
`apps/web`, or `npm run lint --workspace apps/web`.

Say the counts out loud in the PR: passed, failed, skipped.
