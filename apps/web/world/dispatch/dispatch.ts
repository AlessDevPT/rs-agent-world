/**
 * An intent in, an effect out.
 *
 * This is the only layer that invokes a world mutation, and it invokes one
 * only by calling an action the page passed in. It does not import
 * `@/lib/api`, it does not import `app/`, and it does not fetch. The page
 * owns the server action; this module owns the decision to call it.
 *
 * Ui intents become a new `UiState`. A `MovePlacement` is re-checked against
 * `mode` and `can` here, because an intent can be built by something other
 * than `interpret`, and then either handed to the injected action or
 * answered `not_available`. The move route does not exist yet. That answer
 * is the deferral to I2, not a guess at what the route will say.
 *
 * `can` remains UX suppression. A call that does leave is authorized by the
 * API, the same as a call from any other page.
 */

import { reduceUi } from "@/world/dispatch/ui";
import type { UiState } from "@/world/dispatch/ui";
import type {
  Capabilities,
  IslandMode,
  Intent,
  ObjectRef,
  Tile,
  WorldSnapshot,
} from "@/world/types";

/**
 * What an injected world action resolved to.
 *
 * `message` on a failure is a machine code the page can branch on
 * (`not_available`, `forbidden`) or the problem text the action already
 * unwrapped. `requestId` is the problem document's, when the action had one.
 */
export type WorldActionResult<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly message: string; readonly requestId?: string };

/** The arguments a move action is given. `rotation` is omitted when unchanged. */
export interface MovePlacementCall {
  readonly projectId: string;
  readonly ref: ObjectRef;
  readonly tile: Tile;
  readonly rotation?: number;
}

/**
 * The actions and the facts dispatch re-checks.
 *
 * `autolayout` and `movePlacement` are the page's server actions, passed the
 * way `mint` is passed into the realtime client. `movePlacement` is optional
 * because the route it would call does not exist yet; omitting it is what
 * produces `not_available`. `mode` and `can` are re-checked here and are not
 * read from the intent, which does not carry them.
 */
export interface DispatchDeps {
  readonly projectId: string;
  readonly mode: IslandMode;
  readonly can: Capabilities;
  readonly autolayout: (projectId: string) => Promise<WorldActionResult<WorldSnapshot>>;
  readonly movePlacement?: (call: MovePlacementCall) => Promise<WorldActionResult<WorldSnapshot>>;
}

/**
 * The outcome of one intent, or of asking for an auto-layout.
 *
 * `ui` replaces the island's own state and nothing else. `call` is the
 * action's result, untouched. Neither is applied to the projection: a
 * `world_*` write appends no `events` row, so the HTTP result is the only
 * answer, and folding it into the island is the caller's decision.
 */
export type Effect =
  | { readonly kind: "ui"; readonly ui: UiState }
  | { readonly kind: "call"; readonly result: WorldActionResult<WorldSnapshot> };

const FORBIDDEN = "forbidden";
const NOT_AVAILABLE = "not_available";

/**
 * Perform `intent` as far as this layer may.
 *
 * A ui intent never calls an action. A move the mode or `can.arrange`
 * forbids never calls one either, including when an action was injected:
 * the re-check is the point. A move that is allowed and has no action
 * resolves `not_available` without throwing.
 */
export async function dispatch(
  intent: Intent,
  deps: DispatchDeps,
  ui: UiState,
): Promise<Effect> {
  switch (intent.kind) {
    case "Select":
    case "ClearSelection":
    case "OpenInspector":
      return uiEffect(ui, intent);
    case "MovePlacement":
      return move(intent, deps);
    default: {
      const exhaustive: never = intent;
      return exhaustive;
    }
  }
}

/**
 * Run the injected auto-layout.
 *
 * Not a gesture. The island calls this when it initialises a project's
 * view. A viewer (`can.arrange === false`) must not attempt the write, which
 * is `member+` while reading an island is `viewer+`. Live Mode does not
 * block it: an unlaid-out project is empty in either mode, and the call is
 * what gives it tiles.
 */
export async function invokeAutolayout(deps: DispatchDeps): Promise<Effect> {
  if (!deps.can.arrange) return refusal(FORBIDDEN);
  const result = await deps.autolayout(deps.projectId);
  return { kind: "call", result };
}

function uiEffect(ui: UiState, intent: Intent): Effect {
  const next = reduceUi(ui, intent);
  if (next === null) {
    throw new Error(`reduceUi returned null for ${intent.kind}`);
  }
  return { kind: "ui", ui: next };
}

async function move(
  intent: Extract<Intent, { kind: "MovePlacement" }>,
  deps: DispatchDeps,
): Promise<Effect> {
  if (deps.mode !== "build" || !deps.can.arrange) return refusal(FORBIDDEN);
  const action = deps.movePlacement;
  if (action === undefined) return refusal(NOT_AVAILABLE);
  const result = await action(callFor(intent, deps.projectId));
  return { kind: "call", result };
}

function callFor(
  intent: Extract<Intent, { kind: "MovePlacement" }>,
  projectId: string,
): MovePlacementCall {
  const call: MovePlacementCall = {
    projectId,
    ref: intent.ref,
    tile: intent.tile,
  };
  if (intent.rotation === undefined) return call;
  return { ...call, rotation: intent.rotation };
}

function refusal(message: string): Effect {
  return { kind: "call", result: { ok: false, message } };
}
