# `world/` — the island

> **State on 2026-12-04.** The pure layers exist and nothing draws them. There is no
> scene, no React mount and no page: `world/` is imported by nothing outside itself.
> Neither three.js nor Phaser is in any `package.json`. The four island acceptance boxes
> are all claims about what renders, so none of them is ticked — see
> [`docs/STATUS.md`](../../../docs/STATUS.md) for where the milestone stands.
>
> **Gesture layer, same day.** `interpreter/` and `dispatch/` are in. A gesture becomes
> intents, and dispatch turns an intent into an effect through an action the page
> injects. Dispatch does not fetch and does not import the API client. No box moves:
> nothing in this directory is on screen.
>
> **Noted 2026-12-04, after the island page.** `/w/{ws}/p/{p}/island` exists. It does
> not import `world/`. It calls `autolayoutAction` directly.
>
> **Renderer, same day (P16).** The quarantined visual directory is `world/scene/`, not
> `world/phaser/`. The renderer is three.js via `@react-three/fiber` and
> `@react-three/drei`. This note records the decision; it does not add the scene or the
> dependencies. See P16 in
> [`07-DECISION-RECORD.md`](../../../docs/proposals/2026-11-ecosystem-builder/07-DECISION-RECORD.md).

The island is a **projection**. Domain state goes in, a plain `WorldState` comes out, and
the visual layer resolves that into pixels. The contract is goal G8 in
[`docs/01-ARCHITECTURE.md`](../../../docs/01-ARCHITECTURE.md) §6 and, as extended for
Build Mode and Live Mode, §5 of
[`03-API-AND-FRONTEND.md`](../../../docs/proposals/2026-11-ecosystem-builder/03-API-AND-FRONTEND.md).
Read §5 rather than a summary here: a second copy of a contract is a second thing to keep
true. Where §5 still says `phaser/`, P16's annotation is the later word.

## What is here

```
world/
  types.ts        vocabulary: inputs, WorldState, gestures, intents
  types.test.ts   wire compatibility, and the AgentStatus drift check
  projector/      projectBuild, projectLive, the look-up tables
  interpreter/    interpret(gesture, context) -> Intent[]; canPlace
  dispatch/       dispatch(intent, deps, ui) -> Effect; reduceUi
```

`types.ts` is deliberately two-faced. Its `…Input` interfaces are **narrowed subsets of
the wire shapes, in the wire's own spelling**, so an `Agent` from `lib/api/agents` and a
`WorldPlacement` from `lib/realtime/frames` satisfy them by assignment with no adapter —
asserted in `types.test.ts`, which `tsc` covers. Its outputs are the island's own: a
`WorldEntity` carries a tint, a badge and a *sprite name*, never a colour and never a
status string, because resolving a name into art is `world/scene/`'s job and deleting
that directory must leave this one standing.

`projectLive` takes **two arguments, not §5's four**. At milestone I1 an agent's status is
folded onto the agent itself and arrives on an `agent.updated` delta, so the definition
view already carries everything Live Mode draws. `execution` and `recent` are added when
a consumer reads them — I2's lit factory and its `3/5` banner, and the event-keyed
animations of I2 and Phase 9.

## What is not here

`scene/` (three.js scene, camera, lights, procedural buildings) and `bridge/` (the React
mount, one subscription, no React re-render per frame). `phaser/` is not a directory
this tree will grow. P16 renamed it before it existed. No page calls `interpret` or
`dispatch` yet. The move route does not exist, so `MovePlacement` is answered
`not_available`.

## The boundary, and what it does not cover

`eslint.config.mjs` holds five `no-restricted-imports` blocks. The first three were
added before the directory they govern held any code, because a rule added afterwards
only documents the violations that already crept in. The dispatch and bridge blocks
landed with the gesture layer, the bridge one while `world/bridge/` was still empty.

| Scope | Forbids |
|---|---|
| everything except `world/**` | `phaser`, `three`, `@react-three/*`, and anything under `world/scene/` or `world/phaser/` |
| `world/projector/**/*.ts` | `phaser`, `three`, `@react-three/*`, `world/scene/*`, `react`, `react-dom`, `next/*`, `@/lib/api/*` |
| `world/interpreter/**/*.{ts,tsx}` | the same set |
| `world/dispatch/**/*.{ts,tsx}` | `@/lib/api/*`, `next/*`, `app/` |
| `world/bridge/**/*.{ts,tsx}` | `next/*` |

The groups are gitignore-style, so the scene group catches `@/world/scene/scene` and
`../scene/scene` as well as the packages themselves, and the base rule does not exempt a
type-only import — tests included, which is why the API-facing half of the type check
lives in `world/types.test.ts` and not under `projector/` or `dispatch/`. Phaser stays in
the quarantine, the projector and the interpreter. The two new blocks do not reopen it.

**Three things it does not catch**, each measured with a planted import rather than
assumed:

- nothing stops `world/types.ts` importing `@/lib/api/**`. Its `AgentStatus` is a local
  union kept honest by a both-directions typecheck in `types.test.ts` instead.
- the projector's glob is `**/*.ts`, so a `.tsx` file there is bound by nothing at all;
  the quarantine block ignores `world/**` wholesale. The interpreter's glob covers both.
- a bare `fetch` is not a restricted import, in dispatch or anywhere else, and `scene/`
  is still where `three` is allowed. "Dispatch is the only layer that invokes a world
  mutation" is the function, not a glob over the rest of `world/`.

## The two properties worth holding on to

1. **Every animation traces to a real event.** No timers, nothing invented. A still
   island means the agents are genuinely idle, and an `AnimationIntent` exists because
   something was reported.
2. **Deleting `world/scene/` leaves the backend suite and the non-world web suite
   green.** That is T14's gate. Until P16 the ledger named the directory `world/phaser/`.
   The rules date from Phase 0 rather than from the day the scene arrives, which is why
   they already name a directory that does not exist.
