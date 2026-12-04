/**
 * Whether a building may stand on a tile. Pure, and the whole of the check
 * `interpret` makes before it will describe a `MovePlacement`.
 *
 * The database unique key guards the anchor cell only. A footprint that
 * ranges past that cell is this function's job, which is what the
 * `world_nodes` migration says the placement side owes. Width runs along `q`
 * and height along `r`, starting at the anchor. Rotation is a bearing for
 * the sprite, stored beside the footprint rather than applied to it, so a
 * quarter-turn does not swap the two.
 *
 * Every entity occupies its rectangle, including one that is hidden,
 * archived or an orphan. The projector filters nothing, and a tile held by a
 * shuttered building is not free. The building being moved is the exception:
 * it may overlap the cells it already holds.
 */

import type { Grid, ObjectRef, Tile, WorldEntity } from "@/world/types";

/** True when `ref` can be anchored at `tile` without leaving the grid or overlapping. */
export function canPlace(
  tile: Tile,
  ref: ObjectRef,
  entities: readonly WorldEntity[],
  grid: Grid | null,
): boolean {
  if (grid === null) return false;
  const mover = findEntity(entities, ref);
  if (mover === undefined) return false;
  const { width, height } = mover.footprint;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    return false;
  }
  if (!Number.isInteger(tile.q) || !Number.isInteger(tile.r)) return false;

  for (let dq = 0; dq < width; dq += 1) {
    for (let dr = 0; dr < height; dr += 1) {
      const cell: Tile = { q: tile.q + dq, r: tile.r + dr };
      if (!inside(cell, grid)) return false;
      if (blocked(cell, ref, entities)) return false;
    }
  }
  return true;
}

/** The entity a ref names, or undefined when this projection was not given it. */
export function findEntity(
  entities: readonly WorldEntity[],
  ref: ObjectRef,
): WorldEntity | undefined {
  return entities.find((entity) => entity.nodeKind === ref.nodeKind && entity.nodeId === ref.id);
}

function inside(tile: Tile, grid: Grid): boolean {
  return tile.q >= 0 && tile.r >= 0 && tile.q < grid.width && tile.r < grid.height;
}

function blocked(cell: Tile, ref: ObjectRef, entities: readonly WorldEntity[]): boolean {
  return entities.some(
    (entity) =>
      !(entity.nodeKind === ref.nodeKind && entity.nodeId === ref.id) && covers(entity, cell),
  );
}

/** True when `cell` lies in the entity's rectangle. Rotation is not applied. */
function covers(entity: WorldEntity, cell: Tile): boolean {
  const { width, height } = entity.footprint;
  return (
    cell.q >= entity.tile.q &&
    cell.r >= entity.tile.r &&
    cell.q < entity.tile.q + width &&
    cell.r < entity.tile.r + height
  );
}
