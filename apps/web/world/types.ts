/**
 * The island's vocabulary: what the projector is given, and what it returns.
 *
 * `01-ARCHITECTURE.md` §6 states the contract this file types - `project(domain,
 * layout) -> WorldState`, one pure function, no Phaser - and
 * `03-API-AND-FRONTEND.md` §5 extends it to the two projections Build Mode and
 * Live Mode need. Nothing here renders, fetches or holds state.
 *
 * **The inputs are the wire's own shapes, narrowed.** Each `…Input` interface
 * below is a *subset* of what the API returns, spelled the way the API spells
 * it, so `AgentInput` is satisfied by `Agent` from `lib/api/agents` and
 * `PlacementInput` by `WorldPlacement` from `lib/realtime/frames` with no
 * conversion step and no adapter to keep in sync. §6's "`DomainState` is
 * exactly what the API returns" without the layer that usually follows that
 * sentence.
 *
 * Narrowed rather than whole, for the reason `PanelAgent` in
 * `lib/agents/test-panel.ts` gives: `AgentView` carries `instructions`,
 * `labels`, `model_overrides` and `dispatch`, any of which a deployment may
 * have put an endpoint or a token in, and the island needs none of them. A
 * projector that cannot read a field cannot draw it by accident.
 *
 * **The outputs are the island's own.** `WorldEntity` carries no status
 * string, no agent, no wire field: it carries a *tint*, a *badge* and a
 * *sprite name*, because the mapping from a domain fact to how it looks is
 * exactly what the projector is for, and the art that resolves those names is
 * `world/phaser/`'s. That split is what lets the whole visual layer be
 * deleted - goal G8 - and what makes the legibility rules of §5 testable
 * without a canvas.
 *
 * **`AgentStatus` is declared here rather than imported, because of the
 * boundary.** The projector, the interpreter and dispatch are all forbidden
 * from importing `@/lib/api/**`. Dispatch receives actions and does not
 * fetch. So the eight values are written out below, and the drift guard that
 * an import would have given for free is a test instead:
 * `world/types.test.ts` sits outside those directories, may import the API,
 * and asserts the two unions are mutually assignable - so a ninth status on
 * the backend, or a stale one here, is a failing typecheck rather than a
 * silent divergence.
 *
 * `WorldNodeKind` comes from `lib/realtime/frames`, the wire module these
 * inputs are already shaped by rather than a second source of truth, and is
 * re-exported for the projector. Type-only, so it erases: *this* module
 * imports nothing at runtime. Not a claim about `world/` as a whole -
 * `world/projector/rules.ts` imports `statusLabel` as a value, deliberately,
 * so that the island and the agents page cannot word a status differently.
 */

import type { WorldNodeKind, WorldSnapshot } from "@/lib/realtime/frames";

/**
 * Every status an agent can hold: the members of Postgres's `agent_status`,
 * as `lib/api/agents` spells them.
 *
 * Kept in step by a typecheck rather than by an import - `tsc` over
 * `world/types.test.ts`, which compares this union with the API's in both
 * directions. See this file's own note above for why the island owns a copy
 * at all.
 */
export type AgentStatus =
  | "provisioning"
  | "offline"
  | "idle"
  | "working"
  | "blocked"
  | "error"
  | "maintenance"
  | "paused";

/**
 * Re-exported, so that `world/projector/**` can name it while importing
 * nothing but this module.
 *
 * Not a convenience: `eslint.config.mjs` forbids the projector from importing
 * `@/lib/api/*` at all, and the base `no-restricted-imports` rule does not
 * exempt a type-only import. One module naming the island's vocabulary is
 * what lets the projector keep one import.
 */
export type { WorldNodeKind };

/**
 * The body `POST …/world/autolayout` returns, which is the same body as
 * `GET …/world`.
 *
 * Re-exported so `world/dispatch/**` can name that result while importing
 * nothing but this module. The wire module these inputs are already shaped
 * by is the one source; a second declaration would be a second thing to keep
 * true. Type-only, so it erases with the import above.
 */
export type { WorldSnapshot };

// ------------------------------------------------------------- what goes in ---

/**
 * What the island needs to know about an agent.
 *
 * Satisfied by `Agent` as the REST route and the `agent.updated` delta both
 * return it. `status` is folded from events and arrives on a delta, which is
 * why Live Mode needs no execution input at I1: the status *is* in the
 * definition view.
 */
export interface AgentInput {
  readonly id: string;
  readonly agent_key: string;
  readonly display_name: string;
  readonly status: AgentStatus;
  /** Non-null for an archived agent, which keeps its tile and stays visible. */
  readonly archived_at: string | null;
}

/**
 * Where one object stands, and how the backend said to draw it.
 *
 * Satisfied by `WorldPlacement`. `building_kind` is the agent's own
 * `agents.kind` copied by the auto-layout, and `agents.kind` is unvalidated
 * free text - which is the whole reason `resolveBuilding` exists.
 */
export interface PlacementInput {
  readonly node_kind: WorldNodeKind;
  readonly node_id: string;
  readonly tile_q: number;
  readonly tile_r: number;
  readonly width: number;
  readonly height: number;
  readonly rotation: number;
  readonly z_order: number;
  readonly building_kind: string;
  readonly scale: number;
  readonly hidden: boolean;
}

/** The ground, as `GET /v1/projects/{id}/world` returns it. */
export interface LayoutInput {
  readonly theme: string;
  readonly grid_width: number;
  readonly grid_height: number;
}

/**
 * The definition half of the domain: what exists.
 *
 * An array rather than the store's `ReadonlyMap`, because a projection is
 * over a list and `[...state.agents.values()]` is the caller's one-line job.
 */
export interface DefinitionState {
  readonly agents: readonly AgentInput[];
}

/**
 * The presentation half: where things stand.
 *
 * `layout` is null until somebody lays the island out, which is every project
 * until the island calls `POST …/world/autolayout`. `placements` cannot
 * meaningfully be non-empty while it is null - the endpoint creates the layout
 * row before it places anything - but nothing here depends on that.
 */
export interface LayoutState {
  readonly layout: LayoutInput | null;
  readonly placements: readonly PlacementInput[];
}

// ----------------------------------------------------------- what comes out ---

/** The ground to draw, or null when nobody has laid this island out. */
export interface Grid {
  readonly theme: string;
  readonly width: number;
  readonly height: number;
}

/**
 * How a status looks. **Never colour alone** - §5's first legibility rule -
 * so a tint always travels with a glyph, and both are names the art layer
 * resolves rather than values this layer invents.
 */
export interface StatusExpression {
  /** A token, not a colour. `world/phaser/` owns the palette. */
  readonly tint: StatusTint;
  /** A glyph name, so the state survives a colour-blind reader and a screenshot. */
  readonly badge: StatusBadge;
  /** `offline`: the building is shuttered and the character is absent. */
  readonly shuttered: boolean;
  /** A short phrase, for an accessible name, a tooltip and the side rail. */
  readonly describedAs: string;
}

export type StatusTint = "pending" | "calm" | "active" | "attention" | "fault" | "muted" | "absent";

export type StatusBadge =
  | "ellipsis"
  | "dot"
  | "gear"
  | "question"
  | "cross"
  | "wrench"
  | "pause"
  | "unplugged";

/** Which sprite to draw, and whether the kind was one we know. */
export interface Building {
  /** `building_kind` as the backend sent it, unaltered. */
  readonly kind: string;
  /** The sprite to use - the kind itself, or the fallback. */
  readonly sprite: string;
  /**
   * False when `kind` was not one the sprite set knows, so the fallback is in
   * use. Carried rather than hidden: "an unknown `kind` must render as the
   * default building rather than as nothing", and a scene that wants to mark
   * it, or a test that wants to count them, needs to be able to tell.
   */
  readonly known: boolean;
}

/**
 * One cell of the grid.
 *
 * `q` is the column and `r` the row, which is the order the auto-layout walks
 * and the order `world_nodes` stores. The scene turns a pointer into one of
 * these before a gesture ever reaches the interpreter.
 */
export interface Tile {
  readonly q: number;
  readonly r: number;
}

/** One thing standing on the island. */
export interface WorldEntity {
  /**
   * `{node_kind}:{node_id}` - the identity of a placed object, which is the
   * key of `world_nodes` minus the project. Stable across frames, so a scene
   * can diff by it rather than by array position.
   */
  readonly key: string;
  readonly nodeKind: WorldNodeKind;
  readonly nodeId: string;
  readonly tile: Tile;
  readonly footprint: { readonly width: number; readonly height: number };
  readonly rotation: number;
  readonly zOrder: number;
  readonly scale: number;
  readonly building: Building;
  /** What to write on it: the agent's display name, or the id when there is none. */
  readonly label: string;
  /**
   * How it looks right now, or null in Build Mode - which "has no animation,
   * no execution state" - and null for a node kind that has no status to show.
   */
  readonly expression: StatusExpression | null;
  /** Archived, which is not a status and does not replace one. */
  readonly archived: boolean;
  /**
   * A node whose referent this projection was not given.
   *
   * Rendered anyway, and that is the point: "a node whose referent was
   * deleted still holds its tile", and filtering it out "would make the
   * island empty itself in exactly the circumstance the presentation tables
   * exist to survive".
   */
  readonly orphan: boolean;
  /** `world_nodes.hidden`. Left to the scene rather than filtered here. */
  readonly hidden: boolean;
}

/**
 * What one entity should be doing.
 *
 * **Every intent traces to a real fact.** At I1 that fact is the agent's
 * status, which is itself folded from an `events` row - so a `work` intent
 * exists because something reported work, not because a timer went off. The
 * event-keyed intents of §5's Live Mode table (`walk_to` on
 * `workflow.step_dispatched`, a token on `step_succeeded`) need the event
 * feed and arrive with I2 and Phase 9; this type is deliberately the three
 * that status alone can justify.
 */
export interface AnimationIntent {
  readonly entityKey: string;
  readonly kind: AnimationIntentKind;
}

export type AnimationIntentKind = "idle" | "work" | "alert";

export type IslandMode = "build" | "live";

/** One frame's worth of island, as a plain value. */
export interface WorldState {
  readonly mode: IslandMode;
  /** Null when nobody has laid this island out - see `LayoutState.layout`. */
  readonly grid: Grid | null;
  /**
   * In the order the API gave them, which is `z_order` then tile: draw order.
   * Not re-sorted, because the query already did it and a client that sorts
   * is undoing work.
   */
  readonly entities: readonly WorldEntity[];
  /** Empty in Build Mode, which has no animation by definition. */
  readonly intents: readonly AnimationIntent[];
}

// --------------------------------------------------------------- gestures ---

/**
 * One placed object, as a gesture names it.
 *
 * `kind` is `'node'` so a later referent (a route, a district) can join the
 * union without overloading `nodeKind`. `id` is `node_id`. Together with
 * `nodeKind` that is the primary key of `world_nodes` minus the project.
 */
export interface ObjectRef {
  readonly kind: "node";
  readonly nodeKind: WorldNodeKind;
  readonly id: string;
}

/**
 * What the pointer or the keyboard did.
 *
 * A drag's `tile` is already a cell. Screen-to-tile is the scene's job, and
 * this layer never sees a pixel. A key carries the modifiers the browser
 * reported; I1's moves do not read them, and dropping them here would make
 * the next binding a shape change.
 */
export type Gesture =
  | {
      readonly kind: "pick";
      /** The object under the pointer, or null when the pick hit empty ground. */
      readonly target: ObjectRef | null;
    }
  | {
      readonly kind: "drag";
      readonly target: ObjectRef;
      readonly tile: Tile;
    }
  | {
      readonly kind: "key";
      readonly key: string;
      readonly ctrl: boolean;
      readonly shift: boolean;
    };

/**
 * What the interface may offer this viewer.
 *
 * `inspect` is the literal `true` because a pick opens the panel in both
 * modes, including for a viewer. `arrange` is the world-write gate (moves,
 * and auto-layout, which is `member+`). `configure` is carried for the panel
 * the inspector opens; this layer does not read it.
 */
export interface Capabilities {
  readonly inspect: true;
  readonly arrange: boolean;
  readonly configure: boolean;
}

/**
 * Everything `interpret` is allowed to know.
 *
 * Plain data, copied in by the caller. `entities` and `grid` are the
 * projector's, so a placement decision reads the same island the scene
 * draws. `selection` is the island's own ui state, copied across; this layer
 * does not import dispatch.
 *
 * **`can` is UX suppression only. The API is the authority.** A gesture this
 * declines can still be refused by the route, and a gesture this allows is
 * not a grant. Dispatch re-checks `mode` and `can` before it calls anything.
 */
export interface WorldContext {
  readonly mode: IslandMode;
  readonly selection: ObjectRef | null;
  readonly entities: readonly WorldEntity[];
  readonly grid: Grid | null;
  readonly can: Capabilities;
}

/**
 * What a gesture asked for. Nothing here has been performed.
 *
 * `Select`, `ClearSelection` and `OpenInspector` are ui: they change the
 * island's own selection and inspector and make no call. `MovePlacement` is
 * a command: it names a world mutation. `world/dispatch/` is what turns a
 * command into an injected action, and the route, once it exists, is what
 * authorizes it.
 */
export type Intent =
  | { readonly kind: "Select"; readonly target: ObjectRef }
  | { readonly kind: "ClearSelection" }
  | { readonly kind: "OpenInspector"; readonly target: ObjectRef }
  | {
      readonly kind: "MovePlacement";
      readonly ref: ObjectRef;
      readonly tile: Tile;
      /** Omitted when the gesture does not change the bearing. */
      readonly rotation?: number;
    };
