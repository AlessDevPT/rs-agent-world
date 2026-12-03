/**
 * The WebSocket wire: every frame the gateway sends, and a parser for them.
 *
 * `lib/realtime/` is the module `docs/01-ARCHITECTURE.md` §5.5 names -
 * "WebSocket client, cursor handling, reconnect and resync" - and this file is
 * its bottom layer: types and one total function, no socket, no React, no
 * `next/*`, no browser global. The socket's lifecycle, the store and the React
 * binding are separate slices and import this; nothing here imports them.
 *
 * **The frame set is read off the implementation, not off the specification.**
 * `docs/03-API.md` §6 still documents `task.updated`, a `tasks` snapshot key
 * and a `world.updated` frame, and its own banner says §6 was never built -
 * both are history. What is served is
 * `apps/api/src/agentworld/api/ws/frames.py`, cross-checked against
 * `03-API-AND-FRONTEND.md` §4 and `21-M5-REALTIME-SPINE.md` §0. So there is
 * **no `world.updated` here and no `approval.updated`**: the `world` and
 * `approvals` channels are advertised and carry nothing. For `approvals` the
 * reason is that no table exists yet. For `world` it is **not** that nothing
 * can write a placement - `POST …/world/autolayout` has done that since
 * 2026-12-02 - but that a `world_*` write appends **no `events` row**, and
 * every frame is built from an event row. That is by design, not an
 * oversight: `01-DOMAIN-AND-PROTOCOL.md` §10 makes "moving a node produces no
 * row in `events` and no row in `audit_log`" an acceptance criterion.
 * Inventing either frame type here would be inventing protocol.
 *
 * **Payload types are shared with the REST client where the API shares them.**
 * `AgentView`, `ExecutionView` and `ExecutionStepView` are the same models the
 * routes return - `frames.py` dumps those very classes - so `Agent`,
 * `Execution` and `ExecutionStep` are imported from `lib/api/` rather than
 * restated. Four shapes have no REST client type yet and are defined below:
 * workflow, connection, the raw event and the world. They are defined *here*,
 * not in `world/types.ts`, because they are the wire as it arrives; the
 * island's own `WorldState` is a projection of them and is another slice's.
 *
 * **How much this validates, stated rather than left to be discovered.** The
 * envelope is checked exhaustively: the type must be one this release serves,
 * a frame that carries a cursor must carry a whole non-negative one, and
 * `data` must be the right container. Inside `data`, only the fields a
 * consumer *keys on* are checked - an id, a `step_key`, an event's `seq` -
 * and the rest is handed on as the view type it came from. That line is
 * deliberate in both directions. Checking the keys is what makes a store's
 * upsert safe, since an entity with no id cannot be filed anywhere. Not
 * re-checking the other ninety fields is what keeps a server that adds one
 * from having its frames dropped here, and dropping a valid frame is the worse
 * failure: the client would quietly hold stale state with nothing to show for
 * it, which is exactly what `_channels_of` in the gateway avoids by ignoring
 * channel names it does not know rather than refusing them.
 *
 * **Nothing in this module deduplicates by cursor, and nothing may.** One
 * event row can produce several frames on one cursor - an ingested step
 * outcome is `event` *and* `step.updated` - so a filter on "a cursor I have
 * already applied" drops the second frame of every such row. The cursor is
 * for resuming. Duplicate suppression is per raw event `id`, in the store.
 */

import type { Agent, JsonObject } from "@/lib/api/agents";
import type { Execution, ExecutionStep } from "@/lib/api/executions";

// ---------------------------------------------------------------- channels ---

/**
 * The channels a client may name in `subscribe` / `unsubscribe`.
 *
 * `CHANNELS` in `api/ws/frames.py`: one per key of the snapshot's `data`, plus
 * `events` for the raw feed. Three of them - `integrations`, `approvals`,
 * `world` - are served by no frame today and subscribing to one is a silent
 * no-op; they are in the set so the phases that fill them need no protocol
 * change, and they are here for the same reason.
 *
 * The default on a new connection is **all of them**, decided by the server,
 * and the handshake sends the snapshot before it reads a client frame - so a
 * consumer that wants less cannot ask for less in time for the first batch. It
 * filters that batch itself and sends `unsubscribe` after.
 */
export const CHANNELS = [
  "agents",
  "workflows",
  "connections",
  "integrations",
  "executions",
  "approvals",
  "events",
  "world",
] as const;

export type Channel = (typeof CHANNELS)[number];

/**
 * What a client may send. `subscribe` **adds** to the set; `unsubscribe`
 * removes. A `subscribe` that replaced it would make `unsubscribe` redundant,
 * which is the argument `21-M5-REALTIME-SPINE.md` §0 item 4 makes.
 */
export type ClientFrame =
  | { readonly type: "subscribe"; readonly channels: readonly Channel[] }
  | { readonly type: "unsubscribe"; readonly channels: readonly Channel[] }
  | { readonly type: "resume"; readonly cursor: number }
  | { readonly type: "ping" };

// ------------------------------------------------------- payloads, new ones ---

/** `WorkflowView`, from `api/v1/workflows.py`. */
export interface Workflow {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string | null;
  readonly current_version_id: string | null;
  readonly enabled: boolean;
  /** A harness is excluded from the REST listing *and* from the snapshot. */
  readonly is_test_harness: boolean;
  readonly test_for_agent_id: string | null;
  readonly created_at: string | null;
  /** An archive is an `.updated` frame, never a tombstone (P11.4). */
  readonly archived_at: string | null;
}

/** `ConnectionKind`, from `domain/enums.py`. A native enum, so this is total. */
export type ConnectionKind =
  | "grant_tool"
  | "grant_knowledge"
  | "delegate"
  | "trigger"
  | "publish";

/** `ConnectionView`, from `api/v1/workflows.py`. */
export interface Connection {
  readonly id: string;
  readonly kind: ConnectionKind;
  readonly source_kind: string;
  readonly source_id: string;
  readonly target_kind: string;
  readonly target_id: string;
  readonly config: JsonObject;
  readonly requires_approval: boolean;
  readonly enabled: boolean;
}

/**
 * What `connection.deleted` carries, and the whole of it.
 *
 * Four values - project, entity type, entity id, and the frame's own cursor -
 * which is R7's list rather than the single `{id}` the example in
 * `03-API-AND-FRONTEND.md` §4 shows. A connection is the only definition
 * entity that is hard-deleted, so this is the only tombstone there is. An
 * entity document with its fields blanked would be indistinguishable from an
 * update that cleared them, which is why it is not one.
 */
export interface ConnectionTombstone {
  readonly project_id: string;
  readonly entity: "connection";
  readonly id: string;
}

/** `EventSeverity`, from `domain/enums.py`. A native enum, so this is total. */
export type EventSeverity = "debug" | "info" | "warning" | "error" | "critical";

/**
 * What an event is about.
 *
 * `kind` is a plain string and not a union on purpose: `events.subject_kind`
 * is text rather than a native enum, because "a producer on a later protocol
 * minor may send a kind this release has never heard of, and the protocol's
 * first promise is that unknown things are stored rather than rejected"
 * (`domain/protocol/types.py`). A union here would make the client stricter
 * than the database.
 */
export interface EventSubject {
  readonly kind: string;
  readonly ref: string;
}

/**
 * `RawEventView` - the `event` frame's payload, the event as recorded.
 *
 * `type` is a plain string for the reason `EventSubject.kind` is: the taxonomy
 * is open and an unregistered type is storable. The eleven `definition.*`
 * types never arrive here (P10.3): the raw feed is the activity feed and is
 * readable at `viewer`, so configuration history must reach a client on its
 * own channel or not at all.
 */
export interface RawEvent {
  readonly id: string;
  readonly seq: number;
  readonly type: string;
  readonly occurred_at: string;
  readonly subject: EventSubject;
  readonly correlation: JsonObject;
  readonly severity: EventSeverity;
  readonly labels: JsonObject;
  readonly payload: JsonObject;
  /**
   * True when the payload was withheld rather than empty as sent.
   *
   * For an event folding into `execution_steps` the payload is the unnarrowed
   * source of `ExecutionStepView.output` and `.error`, which the steps route
   * narrows on purpose - so it is withheld whole on this channel and the
   * authorized entity arrives on `step.updated`, same batch, same cursor. The
   * flag exists because a bare `{}` would otherwise mean both "the producer
   * sent nothing" and "read the entity delta instead".
   */
  readonly payload_withheld: boolean;
}

/** `ExecutionStepView` plus the key that places it. */
export interface StepUpdate extends ExecutionStep {
  /**
   * Addressing, not state. A `step_key` is unique within an execution and
   * nowhere else, so a client could not file the step without this - and the
   * rest of the payload still validates against the view the steps route
   * returns, which is what R7 asks of a delta.
   */
  readonly execution_id: string;
}

/** `WorldNodeKind`, from `domain/enums.py`. A native enum, so this is total. */
export type WorldNodeKind =
  | "agent"
  | "workflow"
  | "integration"
  | "knowledge_source"
  | "trigger"
  | "approval_desk";

/**
 * `LayoutView` - the island's ground.
 *
 * `tiles` and `landmarks` are `list[Any]` on the server: terrain is the
 * island's own vocabulary and no backend code reads either, so typing their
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
 * `PlacementView` - where one object stands, and how to draw it.
 *
 * `node_kind` and `node_id` are how a client joins this to the thing it
 * places, against the agents it already holds. `building_kind` is free text
 * derived from `agents.kind`, so a sprite set needs a fallback for a value it
 * does not recognise - an unknown kind must not leave a building unrendered.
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
 * `WorldView` - the snapshot's `world` key, equal to `GET …/world`'s body.
 *
 * `layout` is `null` until somebody lays the island out, which is still every
 * project in every deployment: the only writer is
 * `POST /v1/projects/{id}/world/autolayout` and nothing invokes it
 * automatically. **There is no world delta**, because a `world_*` write
 * appends no `events` row for a frame to be built from - so a placement
 * created mid-session does not arrive here, and a client that calls the
 * auto-layout reads the result of its own call.
 */
export interface WorldSnapshot {
  readonly layout: WorldLayout | null;
  readonly placements: readonly WorldPlacement[];
}

/**
 * The snapshot's `data`: every documented key, present even when empty.
 *
 * **Not a superset of what follows.** `executions` is the newest 50 only, no
 * key describes steps at all, and `integrations` and `approvals` are always
 * empty because neither table exists (Phases 3a and 6). A consumer upserts
 * from this and never reads absence as deletion.
 *
 * `agents` and `workflows` include archived rows, which the REST listings
 * hide: an archive arrives as an `.updated` frame carrying the whole entity,
 * so a client that had never been sent the entity would be told to update
 * something it does not hold. What to show is the client's decision, from the
 * `archived_at` the view carries.
 *
 * `integrations` and `approvals` are `readonly unknown[]` rather than a
 * guessed element type. There is nothing to describe yet, and a fabricated
 * shape would be the one thing in this file that no server code backs.
 */
export interface Snapshot {
  readonly agents: readonly Agent[];
  readonly workflows: readonly Workflow[];
  readonly connections: readonly Connection[];
  readonly integrations: readonly unknown[];
  readonly executions: readonly Execution[];
  readonly approvals: readonly unknown[];
  readonly world: WorldSnapshot;
}

// ------------------------------------------------------------------ frames ---

export interface SnapshotFrame {
  readonly type: "snapshot";
  /**
   * The highest `seq` the snapshot's transaction could see.
   *
   * Exactly the boundary between what is in the snapshot and what arrives as a
   * delta - true because the snapshot is read at `REPEATABLE READ` and the
   * sequence is allocated under a lock held to commit, so a visible `seq`
   * implies every lower one is visible too. `0` on a project with no events.
   */
  readonly cursor: number;
  readonly data: Snapshot;
}

export interface AgentUpdatedFrame {
  readonly type: "agent.updated";
  readonly cursor: number;
  readonly data: Agent;
}

export interface WorkflowUpdatedFrame {
  readonly type: "workflow.updated";
  readonly cursor: number;
  readonly data: Workflow;
}

export interface ConnectionUpdatedFrame {
  readonly type: "connection.updated";
  readonly cursor: number;
  readonly data: Connection;
}

export interface ConnectionDeletedFrame {
  readonly type: "connection.deleted";
  readonly cursor: number;
  readonly data: ConnectionTombstone;
}

export interface ExecutionUpdatedFrame {
  readonly type: "execution.updated";
  readonly cursor: number;
  readonly data: Execution;
}

export interface StepUpdatedFrame {
  readonly type: "step.updated";
  readonly cursor: number;
  readonly data: StepUpdate;
}

export interface EventFrame {
  readonly type: "event";
  readonly cursor: number;
  readonly data: RawEvent;
}

/**
 * The answer to a client `ping`, and the only frame the client can provoke.
 *
 * Ordered *after* everything the server had already queued, which is what
 * makes it a usable fence. There is no server-initiated heartbeat frame: the
 * keepalive is the transport's RFC 6455 ping, which uvicorn performs below
 * this protocol, and R14 forbids inventing a frame for it.
 */
export interface PongFrame {
  readonly type: "pong";
  readonly server_time: string;
}

/**
 * Sent alone, then the socket closes. The client's only next move is a fresh
 * snapshot.
 *
 * `reason` is a plain string, not a union of the two the gateway sends today
 * (`cursor_too_old`, `consumer_too_slow`). The set has already grown once -
 * `consumer_too_slow` is not in `docs/03-API.md` §6 - and a union would turn
 * the next addition into a compile error at every consumer while the runtime
 * value stayed a harmless string. The two known values are exported below.
 */
export interface ResyncRequiredFrame {
  readonly type: "resync_required";
  readonly reason: string;
}

/**
 * A refusal the server can still say. `invalid_ticket` arrives before any
 * frame of state and is followed by a close; the other two leave the socket
 * open, because one bad client frame is a client bug and not a reason to drop
 * a stream.
 *
 * `code` is a plain string for the same reason `reason` is.
 */
export interface ErrorFrame {
  readonly type: "error";
  readonly code: string;
}

/** A cursor beyond the replay window, or a client that fell behind. */
export const RESYNC_CURSOR_TOO_OLD = "cursor_too_old";
export const RESYNC_CONSUMER_TOO_SLOW = "consumer_too_slow";

/**
 * The ticket did not check out - malformed, expired, spent, or for another
 * project, all indistinguishable on purpose. Fatal: reconnecting needs a new
 * ticket, and the close code alone cannot say so, because `1008` carries this
 * *and* `resync_required`.
 */
export const ERROR_INVALID_TICKET = "invalid_ticket";
/** A client frame the server could not read, or a `type` it does not know. */
export const ERROR_MALFORMED_FRAME = "malformed_frame";
export const ERROR_UNKNOWN_FRAME = "unknown_frame";

/** A frame carrying a cursor and a whole entity - everything a store applies. */
export type DeltaFrame =
  | AgentUpdatedFrame
  | WorkflowUpdatedFrame
  | ConnectionUpdatedFrame
  | ConnectionDeletedFrame
  | ExecutionUpdatedFrame
  | StepUpdatedFrame
  | EventFrame;

/** Every frame this release serves. */
export type ServerFrame = SnapshotFrame | DeltaFrame | PongFrame | ResyncRequiredFrame | ErrorFrame;

// ------------------------------------------------------------------ parsing ---

/**
 * Why a message was not a frame. Reported rather than swallowed, so a client
 * can log one line instead of silently ignoring a protocol change.
 *
 * `unknown-type` is the expected member and the reason this is not an error
 * path: a later release may add a frame type, and an older client must ignore
 * it and keep its stream.
 */
export type UnknownReason =
  | "not-json"
  | "not-an-object"
  | "no-type"
  | "bad-envelope"
  | "bad-payload"
  | "unknown-type";

/**
 * Anything that was not a frame this release serves.
 *
 * `claimedType` is whatever the message said it was, when it said a string -
 * useful in a log line - and `null` when there was nothing to report.
 *
 * **Named `claimedType` rather than `type`, deliberately.** A refused
 * `agent.updated` would otherwise carry `type: "agent.updated"` on a union
 * whose other members carry the same key, so `frame.type === "agent.updated"`
 * would compile, narrow to *either* member, and let a consumer apply a frame
 * the parser had just rejected. With this spelling `ParsedFrame` has no common
 * key, `frame.type` does not typecheck until `isUnknownFrame` has been
 * consulted, and the compiler enforces the order.
 */
export interface UnknownFrame {
  readonly kind: "unknown";
  readonly reason: UnknownReason;
  readonly claimedType: string | null;
}

export type ParsedFrame = ServerFrame | UnknownFrame;

/**
 * Narrow a parse result. `ServerFrame` has no `kind`, so this is also what
 * lets a consumer switch on `frame.type` afterwards.
 */
export function isUnknownFrame(frame: ParsedFrame): frame is UnknownFrame {
  return "kind" in frame;
}

/**
 * One message from the socket, as a frame or as the reason it is not one.
 *
 * **Total over anything JSON can produce**, which is what a socket delivers:
 * a string of anything at all, a parsed value of any shape, `null`, a number,
 * an array, a frame with no cursor, a payload with no id. None of those
 * throws. The limit worth stating is that this reads properties off the value
 * it is given, so a hand-made object with a throwing getter would throw
 * through it - `JSON.parse` never produces one, and no caller in this codebase
 * passes anything else. The reason totality matters at all: a client that
 * throws on an unexpected frame loses the socket and everything after it, and
 * the thing most likely to send an unexpected frame is a newer server talking
 * to an older page.
 *
 * A string is JSON-parsed - which is what a `message` event carries - and
 * anything else is taken as already parsed.
 */
export function parseFrame(raw: unknown): ParsedFrame {
  let message: unknown = raw;
  if (typeof raw === "string") {
    try {
      message = JSON.parse(raw);
    } catch {
      return unknownFrame("not-json", null);
    }
  }
  if (!isRecord(message)) return unknownFrame("not-an-object", null);

  const type = message["type"];
  if (typeof type !== "string" || type === "") return unknownFrame("no-type", null);

  switch (type) {
    case "snapshot":
      return parseSnapshot(message, type);

    case "agent.updated":
      return withEntity(message, type, (cursor, data) => ({
        type,
        cursor,
        data: asServed<Agent>(data),
      }));
    case "workflow.updated":
      return withEntity(message, type, (cursor, data) => ({
        type,
        cursor,
        data: asServed<Workflow>(data),
      }));
    case "connection.updated":
      return withEntity(message, type, (cursor, data) => ({
        type,
        cursor,
        data: asServed<Connection>(data),
      }));
    case "execution.updated":
      return withEntity(message, type, (cursor, data) => ({
        type,
        cursor,
        data: asServed<Execution>(data),
      }));

    case "connection.deleted":
      return withEntity(message, type, (cursor, data) =>
        data["entity"] === "connection"
          ? { type, cursor, data: asServed<ConnectionTombstone>(data) }
          : // A tombstone whose `entity` is not `connection` is not one this
            // release can file: connections are the only hard-deleted
            // definition entity, so a different value means a protocol the
            // client does not have.
            unknownFrame("bad-payload", type),
      );

    case "step.updated": {
      const body = envelope(message);
      if (body === null) return unknownFrame("bad-envelope", type);
      // Both keys, because a step is filed under the pair: `step_key` is
      // unique inside an execution and nowhere else.
      if (typeof body.data["step_key"] !== "string") return unknownFrame("bad-payload", type);
      if (typeof body.data["execution_id"] !== "string") return unknownFrame("bad-payload", type);
      return { type, cursor: body.cursor, data: asServed<StepUpdate>(body.data) };
    }

    case "event": {
      const body = envelope(message);
      if (body === null) return unknownFrame("bad-envelope", type);
      // `id` is what suppresses a duplicate - publication is at-least-once,
      // so the feed is the one place a repeat is visible - and `seq` is what
      // orders the feed.
      if (typeof body.data["id"] !== "string") return unknownFrame("bad-payload", type);
      if (!Number.isInteger(body.data["seq"])) return unknownFrame("bad-payload", type);
      return { type, cursor: body.cursor, data: asServed<RawEvent>(body.data) };
    }

    case "pong": {
      const serverTime = message["server_time"];
      if (typeof serverTime !== "string") return unknownFrame("bad-envelope", type);
      return { type, server_time: serverTime };
    }

    case "resync_required": {
      const reason = message["reason"];
      if (typeof reason !== "string") return unknownFrame("bad-envelope", type);
      return { type, reason };
    }

    case "error": {
      const code = message["code"];
      if (typeof code !== "string") return unknownFrame("bad-envelope", type);
      return { type, code };
    }

    default:
      return unknownFrame("unknown-type", type);
  }
}

function parseSnapshot(message: Record<string, unknown>, type: "snapshot"): ParsedFrame {
  const body = envelope(message);
  if (body === null) return unknownFrame("bad-envelope", type);

  const data = body.data;
  // The same rule the deltas apply, applied to elements: an entity with no id
  // cannot be filed anywhere, and a snapshot is where a store's whole initial
  // state comes from - so one unusable row refuses the frame rather than
  // handing a consumer an array it has been told is `Agent[]`.
  for (const key of ["agents", "workflows", "connections", "executions"]) {
    if (!everyEntityHasAnId(data[key])) return unknownFrame("bad-payload", type);
  }
  // `integrations` and `approvals` are checked as containers only. They are
  // always empty - neither table exists - so there is no element shape to
  // check against, and inventing one would be the fabrication the types
  // avoid by calling them `unknown[]`.
  for (const key of ["integrations", "approvals"]) {
    if (!Array.isArray(data[key])) return unknownFrame("bad-payload", type);
  }

  const world = data["world"];
  if (!isRecord(world)) return unknownFrame("bad-payload", type);
  // `null` is the live case rather than an edge one - no project has a layout
  // until the auto-layout is called - so it is checked exactly, not coerced.
  const layout = world["layout"];
  if (layout !== null && !isRecord(layout)) return unknownFrame("bad-payload", type);
  if (!everyPlacementIsAddressable(world["placements"])) {
    return unknownFrame("bad-payload", type);
  }

  return { type, cursor: body.cursor, data: asServed<Snapshot>(data) };
}

/**
 * The cursor and `data` of a frame that carries both, or null.
 *
 * A cursor must be a whole number and may not be negative: the sequence
 * starts at 1, `0` is the snapshot of a project with no events, and a
 * fractional or negative one is a message this client should not try to place.
 * `Number.isInteger` also rejects `NaN` and both infinities.
 */
function envelope(
  message: Record<string, unknown>,
): { cursor: number; data: Record<string, unknown> } | null {
  const cursor = message["cursor"];
  const data = message["data"];
  if (typeof cursor !== "number" || !Number.isInteger(cursor) || cursor < 0) return null;
  if (!isRecord(data)) return null;
  return { cursor, data };
}

/** `envelope` plus an id, which is the key every entity delta is filed under. */
function withEntity(
  message: Record<string, unknown>,
  type: string,
  build: (cursor: number, data: Record<string, unknown>) => ParsedFrame,
): ParsedFrame {
  const body = envelope(message);
  if (body === null) return unknownFrame("bad-envelope", type);
  if (typeof body.data["id"] !== "string") return unknownFrame("bad-payload", type);
  return build(body.cursor, body.data);
}

/**
 * The one unchecked step in this module, in one place so it can be read.
 *
 * The envelope and the keys a consumer files by have been checked by the time
 * this is called; the remaining fields are taken as the view model the server
 * dumped, because the server is the schema. See "How much this validates" at
 * the top of the file for why re-checking them would be the worse trade: a
 * field added on the server would start dropping whole frames here, and a
 * dropped frame is state silently lost rather than a visible failure.
 *
 * What it costs, said plainly because nothing else in the repository says it:
 * a server that renamed or retyped a field would hand a consumer `undefined`
 * where this claims a `string`, and **no check would catch it**. These types
 * are hand-written, like every type in `lib/api/`; there is no codegen from
 * `/openapi.json`, no drift test, and no contract test between the two sides.
 * The same gap the REST client already lives with - but this file is where it
 * is widest, because a frame is read by a store rather than by a page.
 */
function asServed<T>(data: Record<string, unknown>): T {
  return data as unknown as T;
}

function unknownFrame(reason: UnknownReason, claimedType: string | null): UnknownFrame {
  return { kind: "unknown", reason, claimedType };
}

/** Every element is an object with an id, which is what a store files it by. */
function everyEntityHasAnId(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every((entry) => isRecord(entry) && typeof entry["id"] === "string")
  );
}

/**
 * Every placement names what it places. `node_kind` and `node_id` are the
 * pair a client joins against the agents it already holds, and a placement
 * without them stands for nothing.
 */
function everyPlacementIsAddressable(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        isRecord(entry) &&
        typeof entry["node_kind"] === "string" &&
        typeof entry["node_id"] === "string",
    )
  );
}

/**
 * A JSON object, and nothing else that `typeof` calls an object.
 *
 * `null` and arrays are both excluded, which matters: `JSON.parse("null")`
 * succeeds and `[1, 2]` is a well-formed message with no `type` to dispatch
 * on. The gateway refuses the same two shapes on the way in.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
