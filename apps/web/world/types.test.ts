/**
 * That the island's input types really are satisfied by what the app holds,
 * and that its one copied union has not drifted from the API's.
 *
 * Its own file, outside `world/projector/`, because both checks need the API
 * types and `eslint.config.mjs` forbids the projector, the interpreter and
 * dispatch from importing `@/lib/api/*` at all - tests included. This file
 * is the drift guard that may, because a copied union with nothing comparing
 * it to its original is the drift it exists to catch.
 *
 * The declarations are the test, and `tsc` covers this file: each `…Input` is
 * a subset of what the API returns, spelled the way the API spells it, so a
 * projection takes the store's own values with no adapter - and a field
 * renamed on either side fails the typecheck rather than drifting.
 */

import { describe, expect, it } from "vitest";

import type { Agent, AgentStatus as ApiAgentStatus } from "@/lib/api/agents";
import type {
  WorldLayout,
  WorldPlacement,
  WorldSnapshot as WireWorld,
} from "@/lib/realtime/frames";
import { projectLive } from "@/world/projector/project";
import { ISLAND_STATUSES } from "@/world/projector/rules";
import type {
  AgentInput,
  AgentStatus,
  LayoutInput,
  PlacementInput,
  WorldSnapshot as IslandWorld,
} from "@/world/types";

describe("the island's inputs", () => {
  it("are satisfied by the wire types the store already holds", () => {
    const fromStore: Agent = {
      id: "a1",
      project_id: "p1",
      agent_key: "scribe",
      display_name: "Scribe",
      interaction_mode: "managed",
      role: null,
      description: null,
      instructions: "a secret the island never reads",
      kind: "workshop",
      labels: {},
      model_profile_id: null,
      model_overrides: {},
      dispatch: {},
      heartbeat_ttl_seconds: 60,
      status: "working",
      status_reason: null,
      capabilities: [],
      current_task_id: null,
      last_heartbeat_at: null,
      archived_at: null,
      liveness: "never_reported",
      seconds_since_heartbeat: null,
    };
    const placed: WorldPlacement = {
      node_kind: "agent",
      node_id: "a1",
      district_id: null,
      tile_q: 1,
      tile_r: 2,
      width: 1,
      height: 1,
      rotation: 0,
      z_order: 0,
      building_kind: "workshop",
      character_kind: null,
      accent_color: null,
      icon: null,
      scale: 1,
      auto_assigned: true,
      hidden: false,
    };
    const ground: WorldLayout = {
      theme: "island-temperate",
      grid_width: 24,
      grid_height: 24,
      tiles: [],
      landmarks: [],
      camera: {},
    };

    const asAgent: AgentInput = fromStore;
    const asPlacement: PlacementInput = placed;
    const asLayout: LayoutInput = ground;

    const live = projectLive(
      { agents: [asAgent] },
      { layout: asLayout, placements: [asPlacement] },
    );

    expect(live.entities[0]?.label).toBe("Scribe");
    expect(live.entities[0]?.expression?.describedAs).toBe("working");
    expect(live.grid?.width).toBe(24);
  });
});

/**
 * The drift guard for the one type the island declares for itself.
 *
 * `world/types.ts` cannot import `@/lib/api/agents`, so `AgentStatus` is
 * written out there - and a copied union with nothing watching it is exactly
 * the second source of truth that goes stale silently. These two annotations
 * are what stops that: each is a conditional type that resolves to `false`
 * when the assignability it names does not hold, so `= true` stops compiling.
 *
 * Two of them rather than one combined check, because the direction that broke
 * is the useful half of the message: the first fails when the island has a
 * status the backend does not, the second when the backend has gained one the
 * island has not been taught to draw - which is the likelier of the two, and
 * the one that would otherwise reach the island as an unhandled tint.
 */
const everyIslandStatusIsAnApiStatus: [AgentStatus] extends [ApiAgentStatus] ? true : false = true;

const everyApiStatusIsAnIslandStatus: [ApiAgentStatus] extends [AgentStatus] ? true : false = true;

/**
 * `world/types.ts` re-exports the wire's `WorldSnapshot` so dispatch can name
 * the auto-layout result without importing the wire module. A local
 * substitute that drifted would still compile the call sites that only set
 * `layout` and `placements`, which is why both directions are checked.
 */
const worldSnapshotIsTheWires: [IslandWorld] extends [WireWorld]
  ? [WireWorld] extends [IslandWorld]
    ? true
    : false
  : false = true;

describe("the island's status union", () => {
  it("is the API's status union, in both directions", () => {
    expect(everyIslandStatusIsAnApiStatus).toBe(true);
    expect(everyApiStatusIsAnIslandStatus).toBe(true);
  });

  it("re-exports the wire's world snapshot, in both directions", () => {
    expect(worldSnapshotIsTheWires).toBe(true);
  });

  it("is the union the look-up table is actually keyed by", () => {
    // The compile-time checks above compare two *types*; this compares the
    // table `statusExpression` reads at runtime against the API union, so a
    // status that exists in both unions but has no row cannot slip through.
    const tabled: readonly ApiAgentStatus[] = ISLAND_STATUSES;

    expect([...tabled].sort()).toStrictEqual([
      "blocked",
      "error",
      "idle",
      "maintenance",
      "offline",
      "paused",
      "provisioning",
      "working",
    ]);
  });
});
