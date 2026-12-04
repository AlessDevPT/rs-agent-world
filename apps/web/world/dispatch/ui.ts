/**
 * The only state the island owns.
 *
 * Selection and the open inspector are presentation. A world write does not
 * change them, and they are not folded from `events`: dragging a building is
 * not a domain event, and neither is opening its panel. `reduceUi` is pure.
 * A command intent returns null, which is how a caller tells "this did not
 * touch the panel" from "the panel is now empty".
 */

import type { Intent, ObjectRef } from "@/world/types";

/** What the island is currently pointing at, and which panel is open. */
export interface UiState {
  readonly selection: ObjectRef | null;
  readonly inspector: ObjectRef | null;
}

/** Both empty. The state before the first pick. */
export const EMPTY_UI: UiState = { selection: null, inspector: null };

/**
 * The next ui state, or null when `intent` is a command.
 *
 * `ClearSelection` closes the inspector as well as the selection. A pick on
 * empty ground emits only that one intent, and a panel left open over
 * nothing would be a selection the gesture had just withdrawn. `Select` and
 * `OpenInspector` each touch one field, so the pair a pick emits composes.
 */
export function reduceUi(ui: UiState, intent: Intent): UiState | null {
  switch (intent.kind) {
    case "Select":
      return { selection: intent.target, inspector: ui.inspector };
    case "ClearSelection":
      return { selection: null, inspector: null };
    case "OpenInspector":
      return { selection: ui.selection, inspector: intent.target };
    case "MovePlacement":
      return null;
    default: {
      const exhaustive: never = intent;
      return exhaustive;
    }
  }
}
