/**
 * What the island offers this viewer.
 *
 * A convenience, not a boundary. `GET …/world` is `viewer` and
 * `POST …/world/autolayout` is `member`; the endpoint is what refuses a
 * viewer who posts one anyway. Hiding the write is so they are not offered
 * a control the API will reject.
 *
 * `inspect`, `arrange` and `configure` are named separately because they are
 * different offers, even where two of them share a rank today. Mode gates
 * writes; this object only says which offers to draw. Move is not one of
 * them — there is no route to dispatch it to yet.
 */

import { roleAtLeast, type MemberRole } from "@/lib/api/tenancy";

export interface IslandCan {
  /** Opening a building. Every member, `viewer` included. */
  readonly inspect: true;
  /** Placing what has no tile yet. `member`. */
  readonly arrange: boolean;
  /** Changing an agent's configuration from the island. `member`. */
  readonly configure: boolean;
}

/** The three offers, from the viewer's role. `inspect` is always open. */
export function islandCan(role: MemberRole): IslandCan {
  return {
    inspect: true,
    arrange: roleAtLeast(role, "member"),
    configure: roleAtLeast(role, "member"),
  };
}

/**
 * One sentence for the placeholder, so the three offers are visible before
 * there is a scene to suppress a control in.
 */
export function islandAccess(can: IslandCan): string {
  const looking = can.inspect ? "Looking is open" : "Looking is closed";
  const arranging = can.arrange ? "arranging is open" : "arranging needs the member role";
  const configuring = can.configure
    ? "configuring is open"
    : "configuring needs the member role";
  return `${looking}; ${arranging}; ${configuring}.`;
}
