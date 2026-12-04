/**
 * What the island shows, and the four things it must never do.
 *
 * Co-located under `world/`, unlike every other test in this app, and
 * deliberately: `vitest.config.ts` already includes `world/**\/*.test.ts`,
 * and goal G8's criterion is that deleting the visual layer leaves "the
 * backend suite and the **non-world** web suite" green - a distinction that
 * is far easier to make when the world's tests live with the world.
 *
 * The four negatives, each with its own case: the projector must not drop an
 * orphan, must not drop an archived or offline agent, must not invent a grid
 * for a project that has no layout row, and must not leave a building
 * unrendered because somebody typed a `kind` nobody recognises.
 *
 * The one case this file does *not* hold is the wire-compatibility check:
 * `eslint.config.mjs` forbids anything under `world/projector/**` from
 * importing `@/lib/api/*`, tests included, and that boundary is worth more
 * than the convenience of one file. It lives in `world/types.test.ts`.
 */

import { describe, expect, it } from "vitest";

import { projectBuild, projectLive } from "@/world/projector/project";
import {
  FALLBACK_BUILDING,
  ISLAND_STATUSES,
  KNOWN_BUILDING_KINDS,
  resolveBuilding,
  statusExpression,
} from "@/world/projector/rules";
import type {
  AgentInput,
  AgentStatus,
  DefinitionState,
  LayoutInput,
  LayoutState,
  PlacementInput,
} from "@/world/types";

// ------------------------------------------------------------- the fixtures ---

function agent(id: string, over: Partial<AgentInput> = {}): AgentInput {
  return {
    id,
    agent_key: `agent-${id}`,
    display_name: `Agent ${id}`,
    status: "idle",
    archived_at: null,
    ...over,
  };
}

function placement(nodeId: string, over: Partial<PlacementInput> = {}): PlacementInput {
  return {
    node_kind: "agent",
    node_id: nodeId,
    tile_q: 0,
    tile_r: 0,
    width: 1,
    height: 1,
    rotation: 0,
    z_order: 0,
    building_kind: "workshop",
    scale: 1,
    hidden: false,
    ...over,
  };
}

const LAYOUT: LayoutInput = { theme: "island-temperate", grid_width: 24, grid_height: 24 };

function world(
  agents: readonly AgentInput[],
  placements: readonly PlacementInput[],
  layout: LayoutInput | null = LAYOUT,
): { definition: DefinitionState; layout: LayoutState } {
  return { definition: { agents }, layout: { layout, placements } };
}

/**
 * Every status, from the table itself rather than from a list written here.
 *
 * A hand-written list would compile happily while missing a ninth status, so
 * the totality the cases below claim would quietly stop being true. Read off
 * `ISLAND_STATUSES`, adding a status to the backend makes the table fail to
 * compile and these cases cover the new row the moment it exists.
 */
const EVERY_STATUS: readonly AgentStatus[] = ISLAND_STATUSES;

// ---------------------------------------------------------------- the tests ---

describe("the ground", () => {
  it("is the layout the backend holds", () => {
    const { definition, layout } = world([], []);

    expect(projectBuild(definition, layout).grid).toEqual({
      theme: "island-temperate",
      width: 24,
      height: 24,
    });
  });

  it("is null when nobody has laid the island out", () => {
    // Which is every project until the island calls the auto-layout. Inventing
    // a 24 by 24 grid here would draw ground the backend does not have.
    const { definition, layout } = world([], [], null);

    expect(projectLive(definition, layout).grid).toBeNull();
  });
});

describe("placing what exists", () => {
  it("gives each placement an entity keyed by its node", () => {
    const { definition, layout } = world(
      [agent("a1")],
      [placement("a1", { tile_q: 3, tile_r: 4, z_order: 2, scale: 1.5, rotation: 90 })],
    );

    const [entity] = projectBuild(definition, layout).entities;

    // `{node_kind}:{node_id}` - `world_nodes`'s key without the project, so a
    // scene can diff frames by it.
    expect(entity?.key).toBe("agent:a1");
    expect(entity?.tile).toEqual({ q: 3, r: 4 });
    expect(entity?.footprint).toEqual({ width: 1, height: 1 });
    expect([entity?.zOrder, entity?.scale, entity?.rotation]).toEqual([2, 1.5, 90]);
    expect(entity?.label).toBe("Agent a1");
  });

  it("keeps the order the API gave, which is draw order", () => {
    // `z_order` then tile, decided by the query. A projector that sorted would
    // be undoing work and inventing a policy for two nodes on one layer.
    const { definition, layout } = world(
      [],
      [placement("a", { z_order: 5 }), placement("b", { z_order: 1 }), placement("c")],
    );

    expect(projectBuild(definition, layout).entities.map((e) => e.nodeId)).toEqual(["a", "b", "c"]);
  });

  it("passes a hidden node through rather than dropping it", () => {
    const { definition, layout } = world([agent("a1")], [placement("a1", { hidden: true })]);

    const [entity] = projectBuild(definition, layout).entities;

    // "Do not draw this" is a drawing decision, so the fact travels and the
    // scene decides.
    expect(entity?.hidden).toBe(true);
    expect(projectBuild(definition, layout).entities).toHaveLength(1);
  });
});

describe("what it must never drop", () => {
  it("renders a node whose agent it was not given", () => {
    // A node whose referent was deleted still holds its tile. Filtering it out
    // would make the island empty itself in exactly the circumstance the
    // presentation tables exist to survive.
    const { definition, layout } = world([], [placement("8f14e45f-ffff-4fff-8fff-ffffffffffff")]);

    const [entity] = projectLive(definition, layout).entities;

    expect(entity?.orphan).toBe(true);
    expect(entity?.label).toBe("agent 8f14e45f");
    expect(entity?.expression).toBeNull();
  });

  it("renders an archived agent, and does not let the archive replace its status", () => {
    const { definition, layout } = world(
      [agent("a1", { archived_at: "2026-12-02T10:00:00Z", status: "working" })],
      [placement("a1")],
    );

    const [entity] = projectLive(definition, layout).entities;

    expect(entity?.archived).toBe(true);
    // Both facts, because an archived agent keeps the status it had and the
    // scene is what combines them.
    expect(entity?.expression?.badge).toBe("gear");
    expect(entity?.orphan).toBe(false);
  });

  it("renders an offline agent shuttered rather than removing it", () => {
    // The acceptance box: "an agent going `offline` stays visible and renders
    // shuttered". The shuttered building *is* the information.
    const { definition, layout } = world([agent("a1", { status: "offline" })], [placement("a1")]);

    const [entity] = projectLive(definition, layout).entities;

    expect(entity?.expression).toEqual({
      tint: "absent",
      badge: "unplugged",
      shuttered: true,
      // `statusLabel`'s word, not one invented here - and deliberately *not*
      // "heartbeat lapsed", which would be false: nothing folds a lapsed
      // heartbeat to `offline`, only `agent.deregistered` and an explicit
      // `agent.status_changed` do. An overdue heartbeat is `liveness: stale`,
      // which this layer does not draw.
      describedAs: "offline",
    });
  });

  it("renders a building for a kind nobody recognises", () => {
    // `agents.kind` is unvalidated free text, so this is the documented
    // requirement rather than a nicety: an unknown kind must render as the
    // default building rather than as nothing.
    const { definition, layout } = world(
      [agent("a1")],
      [placement("a1", { building_kind: "cathedral-of-logs" })],
    );

    const [entity] = projectLive(definition, layout).entities;

    expect(entity?.building).toEqual({
      kind: "cathedral-of-logs",
      sprite: FALLBACK_BUILDING,
      known: false,
    });
  });
});

describe("status, read at a glance", () => {
  it("expresses every status with a tint and a glyph, never a colour alone", () => {
    // §5's first legibility rule, asserted over the whole enumeration rather
    // than over a sample - so a status added later is covered the moment the
    // compiler makes somebody add its row.
    const { definition, layout } = world(
      EVERY_STATUS.map((status, index) => agent(`a${index}`, { status })),
      EVERY_STATUS.map((_status, index) => placement(`a${index}`)),
    );

    const entities = projectLive(definition, layout).entities;

    expect(entities).toHaveLength(EVERY_STATUS.length);
    for (const [index, status] of EVERY_STATUS.entries()) {
      const expression = entities[index]?.expression;
      expect(expression, status).toEqual(statusExpression(status));
      expect(expression?.tint, status).toBeTruthy();
      expect(expression?.badge, status).toBeTruthy();
    }
  });

  it("gives a distinct glyph to every status", () => {
    // Colour may repeat - `maintenance` and `paused` are both muted - but the
    // glyph is what carries the state for a reader who cannot see the tint, so
    // two states sharing one would be the rule failing quietly.
    const badges = EVERY_STATUS.map((status) => statusExpression(status).badge);

    expect(new Set(badges).size).toBe(EVERY_STATUS.length);
  });

  it("shutters exactly one status", () => {
    const shuttered = EVERY_STATUS.filter((status) => statusExpression(status).shuttered);

    expect(shuttered).toEqual(["offline"]);
  });
});

describe("the two modes", () => {
  it("shows no status and no animation in Build Mode", () => {
    // "The island as an editor over the definition graph. No animation, no
    // execution state."
    const { definition, layout } = world([agent("a1", { status: "working" })], [placement("a1")]);

    const built = projectBuild(definition, layout);

    expect(built.mode).toBe("build");
    expect(built.entities[0]?.expression).toBeNull();
    expect(built.intents).toEqual([]);
  });

  it("says which mode it is, and leaves what that permits to the caller", () => {
    // Whether a drag is allowed depends on the viewer's role as well as the
    // mode, and this layer is given neither a role nor a route - so `mode` is
    // the fact, and no per-entity `movable` flag pretends otherwise.
    const { definition, layout } = world([agent("a1")], [placement("a1")]);

    expect(projectBuild(definition, layout).mode).toBe("build");
    expect(projectLive(definition, layout).mode).toBe("live");
  });

  it("emits one intent per agent that has something to be doing", () => {
    const { definition, layout } = world(
      [
        agent("a1", { status: "working" }),
        agent("a2", { status: "error" }),
        agent("a3", { status: "offline" }),
      ],
      [placement("a1"), placement("a2"), placement("a3")],
    );

    const live = projectLive(definition, layout);

    // `offline` contributes nothing: the character is absent, so there is
    // nothing for it to play, and an `idle` would be a claim about an agent
    // that is not there.
    expect(live.intents).toEqual([
      { entityKey: "agent:a1", kind: "work" },
      { entityKey: "agent:a2", kind: "alert" },
    ]);
  });

  it("emits no intent for an archived agent, whose status is frozen", () => {
    // A building archived mid-run would otherwise work away for ever on the
    // strength of a fact that stopped being true. The badge still reports the
    // status, because that is what the record says; the animation would be a
    // claim about now.
    const { definition, layout } = world(
      [agent("a1", { status: "working", archived_at: "2026-12-02T10:00:00Z" })],
      [placement("a1")],
    );

    const live = projectLive(definition, layout);

    expect(live.intents).toEqual([]);
    expect(live.entities[0]?.expression?.badge).toBe("gear");
  });

  it("emits no intent for an orphan or a non-agent node", () => {
    const { definition, layout } = world(
      [],
      [placement("gone"), placement("w1", { node_kind: "workflow" })],
    );

    expect(projectLive(definition, layout).intents).toEqual([]);
  });

  it("is pure: the same input twice gives the same island", () => {
    // No clock, no timer, no counter. "The projector owns no timers and
    // invents no activity. A still island means the agents are genuinely
    // idle."
    const { definition, layout } = world([agent("a1", { status: "working" })], [placement("a1")]);

    expect(projectLive(definition, layout)).toEqual(projectLive(definition, layout));
  });
});

describe("node kinds with no table yet", () => {
  it("places one without a status and without calling it an orphan", () => {
    // Three of the six kinds have no backend yet, and the island may place a
    // node for something before Phase 6 builds one.
    const { definition, layout } = world(
      [],
      [placement("w1", { node_kind: "workflow", building_kind: "factory" })],
    );

    const [entity] = projectLive(definition, layout).entities;

    expect(entity?.nodeKind).toBe("workflow");
    expect(entity?.orphan).toBe(false);
    expect(entity?.expression).toBeNull();
    expect(entity?.building.known).toBe(false);
    expect(entity?.label).toBe("workflow w1");
  });
});

describe("resolveBuilding", () => {
  it("keeps a known kind, and says it was known", () => {
    expect(resolveBuilding("workshop")).toEqual({
      kind: "workshop",
      sprite: "workshop",
      known: true,
    });
  });

  it("forgives the spacing and the capitals a person typed", () => {
    // `agents.kind` is free text somebody wrote by hand, so `"Workshop "` is
    // the same intention as `"workshop"` and falling back for it would be a
    // difference no user could see.
    expect(resolveBuilding("  Workshop ")).toEqual({
      kind: "  Workshop ",
      sprite: "workshop",
      known: true,
    });
  });

  it("falls back for an empty kind as well as an unknown one", () => {
    expect(resolveBuilding("")).toMatchObject({ sprite: FALLBACK_BUILDING, known: false });
    expect(resolveBuilding("zeppelin-hangar")).toMatchObject({
      sprite: FALLBACK_BUILDING,
      known: false,
    });
  });

  it("knows the fallback itself, so nothing falls back to an unknown sprite", () => {
    expect(KNOWN_BUILDING_KINDS).toContain(FALLBACK_BUILDING);
  });
});
