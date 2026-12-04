/**
 * A gesture in, the intents it asks for out. Nothing is performed.
 *
 * A pick names the panel in both modes. Live Mode's inspector is a read-only
 * presentation of the same object; declining the intent there would make the
 * island a picture you cannot ask about. A drag, and a key that moves the
 * selection, are emitted only in Build Mode and only when `can.arrange` is
 * set, and then only when `canPlace` says the destination holds the
 * footprint. Anything mode or `can` forbids is absent from the list, not
 * present and marked rejected.
 *
 * `can` is read here as UX suppression. Dispatch checks it again, and the
 * API is the authority either way.
 */

import { canPlace, findEntity } from "@/world/interpreter/place";
import type { Gesture, Intent, ObjectRef, Tile, WorldContext } from "@/world/types";

/**
 * One cell along the axes the auto-layout walks: `q` is the column, `r` the
 * row. The four names are `KeyboardEvent.key`. Any other key is not a move.
 * `ctrl` and `shift` are on the gesture and do not change the step.
 */
const KEY_STEPS: Readonly<Record<string, Tile>> = {
  ArrowRight: { q: 1, r: 0 },
  ArrowLeft: { q: -1, r: 0 },
  ArrowUp: { q: 0, r: -1 },
  ArrowDown: { q: 0, r: 1 },
};

/** What `gesture` asks for, given `ctx`. An empty list is a declined gesture. */
export function interpret(gesture: Gesture, ctx: WorldContext): readonly Intent[] {
  switch (gesture.kind) {
    case "pick":
      return gesture.target === null ? [{ kind: "ClearSelection" }] : picked(gesture.target);
    case "drag":
      return move(gesture.target, gesture.tile, ctx);
    case "key":
      return keyMove(gesture, ctx);
    default: {
      const exhaustive: never = gesture;
      return exhaustive;
    }
  }
}

function picked(target: ObjectRef): readonly Intent[] {
  return [
    { kind: "Select", target },
    { kind: "OpenInspector", target },
  ];
}

/**
 * A described move, or nothing.
 *
 * The mode and `can.arrange` checks come before placeability on purpose: a
 * viewer in Live Mode is not told that a tile was taken. The current anchor
 * is placeable, so a drop onto the cell the building already occupies is
 * still a `MovePlacement`. Cancelling that write is the action's decision.
 */
function move(ref: ObjectRef, tile: Tile, ctx: WorldContext): readonly Intent[] {
  if (ctx.mode !== "build" || !ctx.can.arrange) return [];
  if (!canPlace(tile, ref, ctx.entities, ctx.grid)) return [];
  return [{ kind: "MovePlacement", ref, tile }];
}

function keyMove(gesture: Extract<Gesture, { kind: "key" }>, ctx: WorldContext): readonly Intent[] {
  const step = KEY_STEPS[gesture.key];
  if (step === undefined) return [];
  const selection = ctx.selection;
  if (selection === null) return [];
  const entity = findEntity(ctx.entities, selection);
  if (entity === undefined) return [];
  return move(selection, { q: entity.tile.q + step.q, r: entity.tile.r + step.r }, ctx);
}
