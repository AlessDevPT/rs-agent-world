/**
 * Every gesture the interpreter accepts, crossed with the two modes and with
 * both booleans of `can`.
 *
 * `inspect` is the literal `true` and has no second value, so it is not a
 * dimension. `configure` is one, and every cell expects it to change nothing:
 * this layer does not read it. The oracle for a move is the spec rather than
 * a second copy of `canPlace`. The fixture's destination is free, so the only
 * things that vary the move are mode and `can.arrange`.
 *
 * A cell that came back non-empty in Live Mode, or with `arrange` false,
 * would be the interpreter emitting what it is required to withhold.
 */

import { describe, expect, it } from "vitest";

import { interpret } from "@/world/interpreter/interpret";
import type {
  Capabilities,
  Gesture,
  Grid,
  Intent,
  IslandMode,
  ObjectRef,
  Tile,
  WorldContext,
  WorldEntity,
} from "@/world/types";

const GRID: Grid = { theme: "island-temperate", width: 4, height: 4 };
const FREE: Tile = { q: 1, r: 0 };

const NODE: ObjectRef = { kind: "node", nodeKind: "agent", id: "a1" };
const OTHER: ObjectRef = { kind: "node", nodeKind: "agent", id: "a2" };
const WORKFLOW: ObjectRef = { kind: "node", nodeKind: "workflow", id: "w1" };

function entity(ref: ObjectRef, tile: Tile, width = 1): WorldEntity {
  return {
    key: `${ref.nodeKind}:${ref.id}`,
    nodeKind: ref.nodeKind,
    nodeId: ref.id,
    tile,
    footprint: { width, height: 1 },
    rotation: 0,
    zOrder: 0,
    scale: 1,
    building: { kind: "workshop", sprite: "workshop", known: true },
    label: ref.id,
    expression: null,
    archived: false,
    orphan: false,
    hidden: false,
  };
}

const ENTITIES: readonly WorldEntity[] = Object.freeze([
  Object.freeze(entity(NODE, { q: 0, r: 0 })),
  Object.freeze(entity(OTHER, { q: 2, r: 0 })),
]);

const MODES = ["build", "live"] as const;
const FLAGS = [true, false] as const;

function context(over: {
  readonly mode: IslandMode;
  readonly arrange: boolean;
  readonly configure: boolean;
  readonly selection?: ObjectRef | null;
  readonly entities?: readonly WorldEntity[];
  readonly grid?: Grid | null;
}): WorldContext {
  const can: Capabilities = {
    inspect: true,
    arrange: over.arrange,
    configure: over.configure,
  };
  return {
    mode: over.mode,
    selection: over.selection === undefined ? NODE : over.selection,
    entities: over.entities ?? ENTITIES,
    grid: over.grid === undefined ? GRID : over.grid,
    can,
  };
}

function label(mode: IslandMode, arrange: boolean, configure: boolean): string {
  return `${mode}, arrange ${arrange}, configure ${configure}`;
}

/** The spec's answer for a move onto a tile the fixture has left free. */
function moveIfAllowed(
  mode: IslandMode,
  arrange: boolean,
  ref: ObjectRef,
  tile: Tile,
): readonly Intent[] {
  if (mode !== "build" || !arrange) return [];
  return [{ kind: "MovePlacement", ref, tile }];
}

describe("interpret", () => {
  describe("across mode and can", () => {
    for (const mode of MODES) {
      for (const arrange of FLAGS) {
        for (const configure of FLAGS) {
          const name = label(mode, arrange, configure);
          const ctx = (): WorldContext => context({ mode, arrange, configure });

          it(`picks a node into Select and OpenInspector (${name})`, () => {
            const gesture: Gesture = { kind: "pick", target: NODE };

            expect(interpret(gesture, ctx())).toEqual([
              { kind: "Select", target: NODE },
              { kind: "OpenInspector", target: NODE },
            ]);
          });

          it(`picks empty ground into ClearSelection (${name})`, () => {
            expect(interpret({ kind: "pick", target: null }, ctx())).toEqual([
              { kind: "ClearSelection" },
            ]);
          });

          it(`drags onto a free tile only when Build allows arranging (${name})`, () => {
            const gesture: Gesture = { kind: "drag", target: NODE, tile: FREE };

            expect(interpret(gesture, ctx())).toEqual(moveIfAllowed(mode, arrange, NODE, FREE));
          });

          it(`steps right only when Build allows arranging (${name})`, () => {
            const gesture: Gesture = { kind: "key", key: "ArrowRight", ctrl: false, shift: false };

            expect(interpret(gesture, ctx())).toEqual(moveIfAllowed(mode, arrange, NODE, FREE));
          });

          it(`treats a key that is not a move as nothing (${name})`, () => {
            const gesture: Gesture = { kind: "key", key: "Escape", ctrl: false, shift: true };

            expect(interpret(gesture, ctx())).toEqual([]);
          });
        }
      }
    }
  });

  describe("a move the fixture cannot hold", () => {
    const allowed = (): WorldContext => context({ mode: "build", arrange: true, configure: false });

    it("describes a drop on the cell the building already occupies", () => {
      const intents = interpret({ kind: "drag", target: NODE, tile: { q: 0, r: 0 } }, allowed());

      expect(intents).toEqual([
        { kind: "MovePlacement", ref: NODE, tile: { q: 0, r: 0 } },
      ]);
      expect(intents[0]).not.toHaveProperty("rotation");
    });

    it("emits nothing when the cell is taken, off the grid, or there is no grid", () => {
      const taken = interpret({ kind: "drag", target: NODE, tile: { q: 2, r: 0 } }, allowed());
      const off = interpret({ kind: "drag", target: NODE, tile: { q: -1, r: 0 } }, allowed());

      expect(taken).toEqual([]);
      expect(off).toEqual([]);
      expect(interpret({ kind: "drag", target: NODE, tile: { q: 1, r: 0 } }, context({
        mode: "build",
        arrange: true,
        configure: true,
        grid: null,
      }))).toEqual([]);
    });

    it("emits nothing for a drag whose target is not on the island", () => {
      const missing: ObjectRef = { kind: "node", nodeKind: "agent", id: "gone" };

      expect(interpret({ kind: "drag", target: missing, tile: FREE }, allowed())).toEqual([]);
    });

    it("emits nothing for a drag whose footprint would cover another building", () => {
      const wide = entity(NODE, { q: 0, r: 0 }, 2);
      const ctx = context({
        mode: "build",
        arrange: true,
        configure: false,
        entities: [wide, entity(OTHER, { q: 2, r: 0 })],
      });

      expect(interpret({ kind: "drag", target: NODE, tile: { q: 1, r: 0 } }, ctx)).toEqual([]);
    });

    it("emits nothing for an arrow with no selection, or a selection the island lacks", () => {
      const arrow: Gesture = { kind: "key", key: "ArrowRight", ctrl: true, shift: true };

      expect(interpret(arrow, context({
        mode: "build",
        arrange: true,
        configure: false,
        selection: null,
      }))).toEqual([]);
      expect(interpret(arrow, context({
        mode: "build",
        arrange: true,
        configure: true,
        selection: { kind: "node", nodeKind: "agent", id: "gone" },
      }))).toEqual([]);
    });

    it("steps one cell, and modifiers do not lengthen or cancel the step", () => {
      const ctx = allowed();
      const down = interpret(
        { kind: "key", key: "ArrowDown", ctrl: true, shift: true },
        ctx,
      );
      const left = interpret({ kind: "key", key: "ArrowLeft", ctrl: false, shift: false }, ctx);
      const up = interpret({ kind: "key", key: "ArrowUp", ctrl: false, shift: false }, ctx);
      const removed = interpret({ kind: "key", key: "Delete", ctrl: false, shift: false }, ctx);

      expect(down).toEqual([{ kind: "MovePlacement", ref: NODE, tile: { q: 0, r: 1 } }]);
      expect(left).toEqual([]);
      expect(up).toEqual([]);
      expect(removed).toEqual([]);
    });

    it("opens the inspector for a non-agent node, whether or not the projection lists it", () => {
      expect(interpret({ kind: "pick", target: WORKFLOW }, allowed())).toEqual([
        { kind: "Select", target: WORKFLOW },
        { kind: "OpenInspector", target: WORKFLOW },
      ]);
    });

    it("does not mutate the entities it was given", () => {
      const before = ENTITIES.map((entity) => entity.tile.q);

      interpret({ kind: "drag", target: NODE, tile: FREE }, allowed());

      expect(ENTITIES.map((entity) => entity.tile.q)).toEqual(before);
    });
  });
});
