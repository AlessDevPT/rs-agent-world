/**
 * The geometry `canPlace` owes, independent of mode and of `can`.
 *
 * A passing case here is a tile the interpreter is then allowed to describe,
 * once Build Mode and `can.arrange` have both said yes. The rotation case is
 * the one that would still pass if a quarter-turn swapped the footprint: the
 * bearing is not a layout transform, and this file is what says so.
 */

import { describe, expect, it } from "vitest";

import { canPlace } from "@/world/interpreter/place";
import type { Grid, ObjectRef, Tile, WorldEntity } from "@/world/types";

const GRID: Grid = { theme: "island-temperate", width: 4, height: 4 };

function ref(id: string): ObjectRef {
  return { kind: "node", nodeKind: "agent", id };
}

function entity(
  id: string,
  tile: Tile,
  footprint: { readonly width: number; readonly height: number } = { width: 1, height: 1 },
  over: { readonly rotation?: number; readonly hidden?: boolean } = {},
): WorldEntity {
  return {
    key: `agent:${id}`,
    nodeKind: "agent",
    nodeId: id,
    tile,
    footprint,
    rotation: over.rotation ?? 0,
    zOrder: 0,
    scale: 1,
    building: { kind: "workshop", sprite: "workshop", known: true },
    label: id,
    expression: null,
    archived: false,
    orphan: false,
    hidden: over.hidden ?? false,
  };
}

const A = ref("a");
const B = ref("b");

describe("canPlace", () => {
  it("accepts a free cell, including the one the building already occupies", () => {
    const entities = [entity("a", { q: 0, r: 0 }), entity("b", { q: 2, r: 0 })];

    expect(canPlace({ q: 1, r: 0 }, A, entities, GRID)).toBe(true);
    expect(canPlace({ q: 0, r: 0 }, A, entities, GRID)).toBe(true);
  });

  it("refuses a cell another entity holds, and a hidden one still holds it", () => {
    const entities = [
      entity("a", { q: 0, r: 0 }),
      entity("b", { q: 1, r: 0 }, { width: 1, height: 1 }, { hidden: true }),
    ];

    expect(canPlace({ q: 1, r: 0 }, A, entities, GRID)).toBe(false);
  });

  it("refuses a cell outside the grid, and refuses the whole move when there is no grid", () => {
    const entities = [entity("a", { q: 0, r: 0 })];

    expect(canPlace({ q: -1, r: 0 }, A, entities, GRID)).toBe(false);
    expect(canPlace({ q: 4, r: 0 }, A, entities, GRID)).toBe(false);
    expect(canPlace({ q: 0, r: 4 }, A, entities, GRID)).toBe(false);
    expect(canPlace({ q: 1, r: 0 }, A, entities, null)).toBe(false);
  });

  it("refuses a fractional cell and a ref this projection does not contain", () => {
    const entities = [entity("a", { q: 0, r: 0 })];

    expect(canPlace({ q: 1.5, r: 0 }, A, entities, GRID)).toBe(false);
    expect(canPlace({ q: 1, r: 0 }, B, entities, GRID)).toBe(false);
  });

  it("keeps a footprint inside the grid and clear of every other rectangle", () => {
    const entities = [
      entity("a", { q: 0, r: 0 }, { width: 2, height: 2 }),
      entity("b", { q: 3, r: 3 }),
    ];

    expect(canPlace({ q: 2, r: 0 }, B, entities, GRID)).toBe(true);
    expect(canPlace({ q: 1, r: 1 }, B, entities, GRID)).toBe(false);
    expect(canPlace({ q: 3, r: 0 }, A, entities, GRID)).toBe(false);
  });

  it("does not swap the footprint when the bearing is a quarter turn", () => {
    // width 2 at q=3 needs a fifth column. A swapped 1x2 would fit, and must
    // not: rotation is how the sprite faces, not which cells it covers.
    const entities = [entity("a", { q: 0, r: 0 }, { width: 2, height: 1 }, { rotation: 90 })];

    expect(canPlace({ q: 3, r: 0 }, A, entities, GRID)).toBe(false);
    expect(canPlace({ q: 2, r: 3 }, A, entities, GRID)).toBe(true);
  });

  it("lets a building overlap the cells it is leaving", () => {
    const entities = [entity("a", { q: 0, r: 0 }, { width: 2, height: 1 })];

    expect(canPlace({ q: 1, r: 0 }, A, entities, GRID)).toBe(true);
  });
});
