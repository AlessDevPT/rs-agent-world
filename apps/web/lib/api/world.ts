/**
 * Typed calls for the island's two routes.
 *
 * Hand-written and deliberately thin, exactly like `realtime.ts`: the shapes
 * mirror `apps/api/src/agentworld/api/v1/world.py` and the functions do nothing
 * but name a path. Phase 5 replaces this file with a generated client, so
 * nothing here should grow a decision.
 *
 * **One body, two routes.** `GET /v1/projects/{id}/world` is `viewer` and
 * `POST /v1/projects/{id}/world/autolayout` is `member`. Both answer 200 with
 * `WorldView` — the auto-layout's result *is* the island it just built, and
 * a second call on a project that is already laid out writes nothing. The
 * socket's snapshot `world` key is this same view (`frames.py` builds it from
 * `WorldView.of`), which is why `lib/realtime/frames.ts` re-exports these
 * types instead of restating them.
 *
 * **No execution state, by construction.** The view has a layout and
 * placements. It has no agent name, no status and no liveness: those come
 * from the agents listing and from live deltas. A client that read a status
 * off this body would be reading a field the API does not send.
 *
 * `layout` is null until a client asks for the auto-layout. Nothing on the
 * server asks. The island page is a client that does, and only when the
 * viewer may arrange.
 */

import type { JsonObject } from "./agents";
import { apiFetch } from "./client";

/** `WorldNodeKind`, from `domain/enums.py`. A native enum, so this is total. */
export type WorldNodeKind =
  | "agent"
  | "workflow"
  | "integration"
  | "knowledge_source"
  | "trigger"
  | "approval_desk";

/**
 * `LayoutView` — the ground.
 *
 * `tiles` and `landmarks` are `list[Any]` on the server. Terrain is the
 * island's own vocabulary and no backend code reads either, so typing the
 * elements here would be inventing a schema. The projector owns that.
 */
export interface WorldLayout {
  readonly theme: string;
  readonly grid_width: number;
  readonly grid_height: number;
  readonly tiles: readonly unknown[];
  readonly landmarks: readonly unknown[];
  readonly camera: JsonObject;
}

/**
 * `PlacementView` — where one object stands, and how to draw it.
 *
 * `node_kind` and `node_id` join this to the thing it places, against the
 * agents the client already holds. `building_kind` is free text taken from
 * `agents.kind`, so an unknown value still has to render.
 */
export interface WorldPlacement {
  readonly node_kind: WorldNodeKind;
  readonly node_id: string;
  readonly district_id: string | null;
  readonly tile_q: number;
  readonly tile_r: number;
  readonly width: number;
  readonly height: number;
  readonly rotation: number;
  readonly z_order: number;
  readonly building_kind: string;
  readonly character_kind: string | null;
  readonly accent_color: string | null;
  readonly icon: string | null;
  readonly scale: number;
  readonly auto_assigned: boolean;
  readonly hidden: boolean;
}

/**
 * `WorldView` — one project's island, and the snapshot's `world` key.
 *
 * `layout` is null, and present, until somebody lays the island out. The key
 * is null rather than absent so a client does not have to discover which
 * keys exist.
 */
export interface WorldView {
  readonly layout: WorldLayout | null;
  readonly placements: readonly WorldPlacement[];
}

/** Read the island. `viewer`. A project in another workspace is a 404. */
export function getWorld(token: string, projectId: string): Promise<WorldView> {
  return apiFetch<WorldView>(`/v1/projects/${projectId}/world`, { token });
}

/**
 * Place every agent that has no tile yet. `member`.
 *
 * 200 and the island, not 201. The route takes no body: it lays out the
 * project named in the path, and sending `{}` would invent a request shape.
 * Idempotent — a laid-out project is returned unchanged — so a second call
 * is not a second arrangement.
 */
export function autolayoutWorld(token: string, projectId: string): Promise<WorldView> {
  return apiFetch<WorldView>(`/v1/projects/${projectId}/world/autolayout`, {
    token,
    method: "POST",
  });
}
