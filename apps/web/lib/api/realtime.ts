/**
 * The one call that opens a live stream: minting a WebSocket ticket.
 *
 * Hand-written and deliberately thin, exactly like `agents.ts` and
 * `executions.ts`; the shape mirrors `apps/api/src/agentworld/api/v1/realtime.py`
 * and the function does nothing but name a path.
 *
 * **Why a ticket exists at all.** A browser cannot set a header on a
 * WebSocket, so the only place a credential could ride is the query string -
 * where it reaches every access log and proxy on the way. The exchange is
 * therefore: present the JWT to this ordinary authorized route, get back a
 * ticket worth sixty seconds and one connection, and spend it on the socket.
 * That is `docs/03-API.md` §6's reasoning and the API's own.
 *
 * **It is `viewer`, which is the floor** - `MINIMUM_ROLE` in
 * `domain/policy.py` - so every member of the workspace passes it and a
 * non-member gets a 404 from the project lookup before authorization is
 * consulted. The practical consequence for a caller: **404 is the refusal to
 * expect, and 403 is unreachable here** for a signed-in user. A viewer may
 * open an island and watch it, and is refused only when they try to change
 * one.
 *
 * **The ticket is a credential, short-lived and narrow but a credential.**
 * Never log it, never put it in a thrown error's message, and spend it once.
 * A second connection with the same string is refused once the first has
 * reached the gateway, because `redeem` consumes the row before it compares
 * the secret - so treating a ticket as reusable would work intermittently,
 * which is worse than never.
 *
 * **A mint is not free, which bounds how often a client may retry.** Each one
 * writes a `ws_tickets` row that nothing sweeps and an `audit_log` row -
 * deliberately, because "who opened a stream on this project" is a question
 * an owner is entitled to answer - so a reconnect loop that minted without a
 * backoff would be writing two rows per attempt.
 */

import { apiFetch } from "./client";

/**
 * What the mint returns. The ticket string appears exactly once: there is no
 * route that returns it again, and nothing stores it.
 */
export interface StreamTicket {
  /**
   * Present it as the `ticket` query parameter of `stream_path`. Single-use.
   */
  readonly ticket: string;
  /** After this instant the ticket is refused, spent or not. */
  readonly expires_at: string;
  readonly project_id: string;
  /**
   * Where to connect, as the API spells it - `/v1/ws/projects/{id}`.
   *
   * Returned by the API so a client does not build the path itself, "which is
   * how a client ends up pinned to a URL shape". Resolve it against
   * `publicEnv.wsUrl`, which is the origin half and the only part the browser
   * bundle knows.
   */
  readonly stream_path: string;
}

/**
 * Mint a single-use ticket for this project's stream. `viewer`.
 *
 * 201, because a ticket is a thing that now exists rather than a reading of
 * something that already did. Tenant-scoped like every project-addressed
 * route: a project in another workspace is a 404, so a refusal never reveals
 * that the id is real.
 */
export function mintStreamTicket(token: string, projectId: string): Promise<StreamTicket> {
  return apiFetch<StreamTicket>(`/v1/projects/${projectId}/ws-ticket`, {
    token,
    method: "POST",
  });
}
