/**
 * Domain state in, island out. The whole of goal G8's frontend half.
 *
 * `01-ARCHITECTURE.md` §6 defines the island as "a projection, defined by one
 * pure function", and §5 of `03-API-AND-FRONTEND.md` splits it into the two
 * the modes need. These are those two functions: plain data in, a plain
 * `WorldState` out, no canvas, no React, no fetching, no clock. That is what
 * makes "deleting `world/phaser/` leaves both suites green" achievable, and
 * what lets the legibility rules be unit tests instead of opinions.
 *
 * **`projectLive(definition, layout)` is the interface at I1, by decision.**
 * §5 sketches Live Mode as `projectLive(definition, execution, recent,
 * layout)`, and the two extra inputs are real - they are simply later slices'.
 * Everything I1 asks of Live Mode is a status tint and a badge, and an agent's
 * `status` is folded onto the agent itself and arrives on an `agent.updated`
 * delta, so it is already in the definition view. `execution` arrives with I2,
 * which lights the running workflow's factory and puts `3/5` on its banner;
 * `recent` arrives with the event-keyed animations of I2 and Phase 9. Each is
 * added when it has a consumer that reads it, because a parameter nothing
 * reads is a promise rather than an interface - and a signature is cheaper to
 * widen then than a wrong projection is to unpick now.
 *
 * **What the two modes actually differ by**, therefore: Live Mode expresses
 * status and emits intents; Build Mode expresses neither, because it "has no
 * animation, no execution state". `mode` is the whole of the difference a
 * scene needs - there is deliberately no per-entity `movable` flag, because
 * whether a drag is allowed depends on the viewer's role as well as the mode
 * (the move route is `member+`, and reading an island is `viewer+`), and this
 * layer is given neither a role nor, yet, a route to call.
 *
 * **Nothing is filtered out.** Not an orphan, not an archived agent, not a
 * `hidden` node. An island that empties itself when something goes wrong
 * would be useless at exactly the moment it matters, which is the argument
 * `WorldRepository.placements` makes for returning orphans and §5 makes for
 * keeping an offline agent's building on the map. `hidden` is passed through
 * for the scene to honour, because "do not draw this" is a drawing decision.
 */

import { resolveBuilding, statusExpression, STATUS_INTENTS } from "@/world/projector/rules";
import type {
  AgentInput,
  AnimationIntent,
  DefinitionState,
  Grid,
  LayoutState,
  PlacementInput,
  WorldEntity,
  WorldState,
} from "@/world/types";

/** The island as an editor over the definition graph. */
export function projectBuild(definition: DefinitionState, layout: LayoutState): WorldState {
  const agents = index(definition);
  return {
    mode: "build",
    grid: toGrid(layout),
    entities: layout.placements.map((placement) => entity(placement, agents, false)),
    // Empty by definition, not by accident: Build Mode shows what exists, and
    // an animation in an editor would be claiming something is happening.
    intents: [],
  };
}

/** The island as a projection of live state. */
export function projectLive(definition: DefinitionState, layout: LayoutState): WorldState {
  const agents = index(definition);
  const entities = layout.placements.map((placement) => entity(placement, agents, true));
  return {
    mode: "live",
    grid: toGrid(layout),
    entities,
    intents: intentsFor(entities, agents),
  };
}

/** The agents by id, built once per projection rather than scanned per node. */
function index(definition: DefinitionState): ReadonlyMap<string, AgentInput> {
  return new Map(definition.agents.map((agent) => [agent.id, agent]));
}

function toGrid(layout: LayoutState): Grid | null {
  // Null rather than an invented 24 by 24: no project has a layout row until
  // the island calls the auto-layout, and drawing a grid the backend does not
  // have would be the one thing this layer must never do.
  if (layout.layout === null) return null;
  return {
    theme: layout.layout.theme,
    width: layout.layout.grid_width,
    height: layout.layout.grid_height,
  };
}

function entity(
  placement: PlacementInput,
  agents: ReadonlyMap<string, AgentInput>,
  live: boolean,
): WorldEntity {
  // Only an `agent` node joins to an agent. The other five kinds of
  // `WorldNodeKind` have no table yet - the island can place a node for
  // something before Phase 6 builds its backend - so they are drawn with no
  // status and are not orphans for lacking one.
  const isAgent = placement.node_kind === "agent";
  const agent = isAgent ? agents.get(placement.node_id) ?? null : null;

  return {
    key: `${placement.node_kind}:${placement.node_id}`,
    nodeKind: placement.node_kind,
    nodeId: placement.node_id,
    tile: { q: placement.tile_q, r: placement.tile_r },
    footprint: { width: placement.width, height: placement.height },
    rotation: placement.rotation,
    zOrder: placement.z_order,
    scale: placement.scale,
    building: resolveBuilding(placement.building_kind),
    label: agent === null ? fallbackLabel(placement) : agent.display_name,
    expression: live && agent !== null ? statusExpression(agent.status) : null,
    // Archived is not a status and does not replace one: an archived agent
    // keeps the status and heartbeat it had, so the scene gets both facts and
    // decides how to combine them.
    archived: agent !== null && agent.archived_at !== null,
    orphan: isAgent && agent === null,
    hidden: placement.hidden,
  };
}

/**
 * Something to call a node whose agent this projection was not given.
 *
 * The node id's first segment, which is a uuid's first group - enough to tell
 * two orphans apart and to quote in a bug report, and short enough to fit on a
 * building. A placeholder, because the alternative is an unlabelled shape and
 * the island's whole claim is that it can be read at a glance.
 */
function fallbackLabel(placement: PlacementInput): string {
  const head = placement.node_id.split("-")[0] ?? placement.node_id;
  return `${placement.node_kind} ${head}`;
}

/**
 * One intent per entity that has something to be doing.
 *
 * Entity order, so the list is as deterministic as the entities are. Three
 * things contribute nothing rather than something it would be wrong to play:
 * an entity with no agent; an agent whose status has no intent (`offline`,
 * whose character is absent); and **an archived agent**, whose status is
 * frozen at whatever it held when it was archived - so a building archived
 * mid-run would otherwise work away for ever on the strength of a fact that
 * stopped being true. Its badge still reports that status, because that is
 * what the record says; only the animation, which would be a claim about
 * *now*, is withheld.
 */
function intentsFor(
  entities: readonly WorldEntity[],
  agents: ReadonlyMap<string, AgentInput>,
): readonly AnimationIntent[] {
  const intents: AnimationIntent[] = [];
  for (const entity of entities) {
    if (entity.nodeKind !== "agent") continue;
    const agent = agents.get(entity.nodeId);
    if (agent === undefined || agent.archived_at !== null) continue;
    const kind = STATUS_INTENTS[agent.status];
    if (kind === null) continue;
    intents.push({ entityKey: entity.key, kind });
  }
  return intents;
}
