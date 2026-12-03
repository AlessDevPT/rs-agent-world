/**
 * The live state of one project, and the frames that move it.
 *
 * Two functions and a state type, all pure. No socket, no React, no
 * `next/*`, no browser global, no clock: `applyFrame(state, frame)` is the
 * whole of what a frame does, so every rule below is a unit test rather than
 * something that has to be observed on a running page. The socket that will
 * produce the frames is `client.ts` (S4) and the React binding is S5; neither
 * exists yet, neither is imported here, and this module is what they will
 * agree on.
 *
 * **Copy on write, and nothing is ever mutated in place.** Every update
 * builds a new `Map` or array from the old one, so a state a consumer is
 * still holding - a render in flight, a `useSyncExternalStore` snapshot -
 * cannot change under it. That is also what makes a reference comparison a
 * valid "did anything change?" test, which is how a frame that changes
 * nothing avoids a re-render: `applyFrame` returns **the state it was given**,
 * by identity, for a frame that carries no state - an unknown frame, a
 * control frame, or a duplicate event that is no further on than the cursor
 * already reached.
 *
 * **The three rules a client of this protocol gets wrong, stated once.**
 *
 * 1. **Never deduplicate by cursor.** One event row can produce several
 *    frames on one cursor - an ingested step outcome is `event` *and*
 *    `step.updated`, both at the same `seq` - so a store that skipped a frame
 *    whose cursor it had already seen would apply the first and silently drop
 *    the second. Every frame is applied in arrival order, whatever its
 *    cursor. Duplicate *events* are suppressed by `RawEvent.id`, which is the
 *    only identity a repeat actually shares.
 * 2. **`state.cursor` is not the resume cursor.** It is the highest cursor
 *    observed, kept for diagnostics and nothing else. Resuming will be the
 *    socket's business: the agreed rule is that it resumes from one *before*
 *    its last cursor, so a row delivered in part is delivered again, and that
 *    rule belongs in `client.ts` (S4), which is not written yet. Reading this
 *    field as a resume position would reach the wrong number for the
 *    right-looking reason.
 * 3. **A snapshot is not a superset of what it replaces.** It carries at most
 *    the newest 50 executions
 *    (`repositories/executions.py`'s `list_in_project`, `limit: int = 50`),
 *    **no execution steps at all** - no snapshot key describes them - and
 *    empty `integrations` and `approvals`, because neither table exists. So a
 *    snapshot *upserts*: an agent, a workflow or an execution it does not
 *    mention is kept, never deleted.
 *
 *    **Connections are the exception, and the exception is the interesting
 *    part.** A `connection.deleted` tombstone that fell in a gap the gateway
 *    answered with `resync_required` is never delivered at all, so under a
 *    pure upsert the deleted connection would survive every later snapshot -
 *    permanently, with nothing left to remove it. Connections are the only
 *    hard-deleted entity here, and `ConnectionRepository.list_all`
 *    (`repositories/definitions.py`) takes no limit, so the snapshot's
 *    `connections` is the *complete* set rather than a page of it. A complete
 *    read may be treated as authoritative: that set is replaced, and absence
 *    from it really does mean gone. The other three are capped or filtered,
 *    where absence means nothing of the kind.
 *
 * **What this module trusts, and what it therefore cannot be blamed for.**
 * `parseFrame` validates the envelope and the identity fields a frame is
 * filed under - an entity's `id`, a step's `execution_id` and `step_key`, an
 * event's `id` and `seq` - and **not** every field of every payload. This
 * module indexes on exactly those validated fields and reads nothing else, so
 * no undefined key can reach a `Map` key from here. Everything deeper is the
 * view model as the server dumped it, unrevalidated, which `frames.ts` says
 * plainly and this module does not improve on: a consumer reading
 * `agent.display_name` is trusting the API, not this store.
 */

import type { Agent } from "@/lib/api/agents";
import type { Execution } from "@/lib/api/executions";
import {
  isUnknownFrame,
  type Connection,
  type ParsedFrame,
  type RawEvent,
  type SnapshotFrame,
  type StepUpdate,
  type Workflow,
  type WorldSnapshot,
} from "@/lib/realtime/frames";

/**
 * How many raw events are kept, newest first.
 *
 * A choice, with two reasons behind the number. It matches the *default* of
 * `REALTIME_PUBLISH_BATCH_ROWS` - a setting, so a deployment can raise it to
 * 5,000 - which means a typical burst arriving as one publisher pass fits
 * without the ring evicting inside it, and that matters because duplicate
 * suppression is scoped to the ring. And it is several times what any
 * activity feed shows, so the bound is reached by a busy project rather than
 * by a normal one.
 *
 * **It is also the field most likely to want tuning.** Every
 * `agent.heartbeat` is an `event` frame, so on a project with several agents
 * beating every sixty seconds heartbeats alone will evict everything else
 * from 200 slots within minutes. A consumer that wants a readable feed will
 * want to filter by type or to stop subscribing to `events`, and neither is
 * this module's decision.
 */
export const RECENT_EVENT_CAPACITY = 200;

/**
 * Everything one project's socket has said, as a consumer reads it.
 *
 * Maps rather than arrays, keyed by the id the protocol files each entity
 * under, because every delta is a whole-entity upsert and an array would make
 * each one a scan. `ReadonlyMap` and `readonly` are the contract; the copy-on
 * -write discipline above is what makes the contract true at runtime, since a
 * `Map` has no frozen form.
 */
export interface RealtimeState {
  /**
   * The highest cursor seen, or 0 before anything has arrived.
   *
   * Diagnostics. **Not a resume position** - see rule 2 at the top of this
   * file. It never moves backwards, so a late frame or a second snapshot
   * cannot make it look like the stream went back in time.
   */
  readonly cursor: number;
  readonly agents: ReadonlyMap<string, Agent>;
  readonly workflows: ReadonlyMap<string, Workflow>;
  readonly connections: ReadonlyMap<string, Connection>;
  readonly executions: ReadonlyMap<string, Execution>;
  /**
   * Steps by execution, then by step key.
   *
   * Nested rather than keyed on a joined string, and that is a correctness
   * choice: a `step_key` is author-written, so any separator a composite key
   * picked could in principle appear inside one. Nesting makes "a step
   * belongs to an execution" structural instead of conventional, and makes
   * one execution's steps a lookup rather than a filter.
   *
   * **Never populated by a snapshot**, which carries no steps. They arrive
   * only as `step.updated` deltas, which is also why a snapshot must not
   * clear them: re-snapshotting would otherwise empty the step list of every
   * execution on screen.
   */
  readonly steps: ReadonlyMap<string, ReadonlyMap<string, StepUpdate>>;
  /**
   * The raw feed, newest first, at most `RECENT_EVENT_CAPACITY`.
   *
   * Arrival order, not re-sorted. The gateway sends rows in `seq` order and
   * replays them in `seq` order, so arrival order already is that order; a
   * client that sorted would be undoing the server's work and inventing a
   * policy for two events on one cursor.
   */
  readonly recent: readonly RawEvent[];
  /**
   * The island's ground and what stands on it, from the snapshot alone.
   *
   * There is no world delta - a `world_*` write appends no `events` row for a
   * frame to be built from - so this changes when a snapshot arrives and at
   * no other time. A client that calls `POST …/world/autolayout` reads the
   * result of its own call rather than waiting for this to catch up.
   */
  readonly world: WorldSnapshot;
}

/**
 * Before anything has arrived. Shared, and safe to share because nothing in
 * this module mutates a state it is given.
 */
export const EMPTY_STATE: RealtimeState = {
  cursor: 0,
  agents: new Map(),
  workflows: new Map(),
  connections: new Map(),
  executions: new Map(),
  steps: new Map(),
  recent: [],
  world: { layout: null, placements: [] },
};

/**
 * One frame, applied.
 *
 * Takes a `ParsedFrame`, so an `UnknownFrame` is an ordinary input rather
 * than something a caller has to filter out first - and is the clearest case
 * of the identity rule: an unrecognised frame returns the same state object,
 * so a newer server's extra frames cost a client nothing and change nothing.
 * The control frames do the same. `resync_required` in particular does **not**
 * clear anything: what to do about it is the socket's decision, and throwing
 * away state the client can still show while it re-handshakes would be this
 * module deciding for it.
 */
export function applyFrame(state: RealtimeState, frame: ParsedFrame): RealtimeState {
  if (isUnknownFrame(frame)) return state;

  switch (frame.type) {
    case "snapshot":
      return applySnapshot(state, frame);

    case "agent.updated":
      return {
        ...state,
        cursor: Math.max(state.cursor, frame.cursor),
        agents: withEntry(state.agents, frame.data.id, frame.data),
      };

    case "workflow.updated":
      return {
        ...state,
        cursor: Math.max(state.cursor, frame.cursor),
        workflows: withEntry(state.workflows, frame.data.id, frame.data),
      };

    case "connection.updated":
      return {
        ...state,
        cursor: Math.max(state.cursor, frame.cursor),
        connections: withEntry(state.connections, frame.data.id, frame.data),
      };

    case "connection.deleted":
      // The one deletion in the protocol. A connection is the only definition
      // entity that is hard-deleted; agents and workflows are archived, and an
      // archive arrives as an `.updated` frame carrying `archived_at`, so
      // removing one here would hide a row that is still addressable.
      return {
        ...state,
        cursor: Math.max(state.cursor, frame.cursor),
        connections: withoutEntry(state.connections, frame.data.id),
      };

    case "execution.updated":
      return {
        ...state,
        cursor: Math.max(state.cursor, frame.cursor),
        executions: withEntry(state.executions, frame.data.id, frame.data),
      };

    case "step.updated":
      return {
        ...state,
        cursor: Math.max(state.cursor, frame.cursor),
        steps: withStep(state.steps, frame.data),
      };

    case "event": {
      const recent = withEvent(state.recent, frame.data);
      const cursor = Math.max(state.cursor, frame.cursor);
      // A suppressed duplicate that is also no further on than the cursor
      // already reached has changed nothing, so the same object goes back and
      // a `useSyncExternalStore` consumer does not re-render for it. Both
      // halves are checked because a duplicate can still carry the stream
      // forward: a resume re-delivers one row, and the row after it is new.
      if (recent === state.recent && cursor === state.cursor) return state;
      return { ...state, cursor, recent };
    }

    case "pong":
    case "resync_required":
    case "error":
      // No state, and deliberately the same object back: a ping answered or a
      // refusal said is something the socket acts on, not something a view
      // re-renders for.
      return state;
  }
}

/**
 * The first frame of a connection, applied as an upsert.
 *
 * **Upsert for three of the four entity sets**, which is rule 3 at the top of
 * this file in code: agents, workflows and executions are merged into what is
 * already held, and one the snapshot does not mention survives. The
 * alternative - treating the snapshot as the truth and dropping the rest -
 * looks right until the second snapshot, where it would delete the 51st
 * execution and every step of every execution on screen.
 *
 * **Connections are replaced**, because that set alone arrives complete:
 * `ConnectionRepository.list_all` has no limit. That is what closes the one
 * hole an upsert leaves - a tombstone lost in a gap that ended in
 * `resync_required` is never re-sent, so without this the deleted connection
 * would stay on screen for the life of the page. Here it is gone at the next
 * snapshot. The cost is stated rather than hidden: absence from this one set
 * *is* read as deletion, so if the API ever paginates it, this line becomes
 * wrong in the dangerous direction and must change with it.
 *
 * Three things it deliberately leaves alone. **Steps**, because a snapshot
 * carries none. **The event ring**, for the same reason: no snapshot key
 * describes events, and emptying the feed on a reconnect would delete history
 * the client had correctly received. And `integrations` / `approvals`, which
 * are always empty lists and have no state here to merge into. They are read
 * off the wire by `frames.ts` - as `unknown[]`, because there is nothing to
 * describe - so the day a table exists behind one, the change is a type there
 * and a field here, and nowhere else.
 *
 * `world` **is** replaced rather than merged, because unlike the entity sets
 * the snapshot's `world` is the complete read - the same body
 * `GET /v1/projects/{id}/world` returns - so merging placements would
 * resurrect one that had been removed.
 */
export function applySnapshot(state: RealtimeState, frame: SnapshotFrame): RealtimeState {
  const data = frame.data;
  return {
    cursor: Math.max(state.cursor, frame.cursor),
    agents: withAll(state.agents, data.agents, (agent) => agent.id),
    workflows: withAll(state.workflows, data.workflows, (workflow) => workflow.id),
    // The one set that is replaced rather than merged. See the docstring.
    connections: keyedBy(data.connections, (connection) => connection.id),
    executions: withAll(state.executions, data.executions, (execution) => execution.id),
    steps: state.steps,
    recent: state.recent,
    world: data.world,
  };
}

/** One execution's steps, or an empty map. A lookup, not a filter. */
export function stepsOf(
  state: RealtimeState,
  executionId: string,
): ReadonlyMap<string, StepUpdate> {
  return state.steps.get(executionId) ?? EMPTY_STEPS;
}

const EMPTY_STEPS: ReadonlyMap<string, StepUpdate> = new Map();

function withEntry<T>(map: ReadonlyMap<string, T>, id: string, value: T): ReadonlyMap<string, T> {
  // Whole-entity replacement rather than a merge of fields. Every delta is a
  // complete entity - "deltas stay whole-entity snapshots, not patches, so an
  // ordering bug cannot produce a half-applied entity" - so merging would
  // keep a field the server had just cleared.
  const next = new Map(map);
  next.set(id, value);
  return next;
}

function withoutEntry<T>(map: ReadonlyMap<string, T>, id: string): ReadonlyMap<string, T> {
  // Copied even when the id is absent, which costs one map and buys a simpler
  // rule: a tombstone for something never held is not an error, and nothing
  // downstream has to care whether it was a repeat.
  const next = new Map(map);
  next.delete(id);
  return next;
}

function keyedBy<T>(values: readonly T[], idOf: (value: T) => string): ReadonlyMap<string, T> {
  const next = new Map<string, T>();
  for (const value of values) next.set(idOf(value), value);
  return next;
}

function withAll<T>(
  map: ReadonlyMap<string, T>,
  values: readonly T[],
  idOf: (value: T) => string,
): ReadonlyMap<string, T> {
  if (values.length === 0) return map;
  const next = new Map(map);
  for (const value of values) next.set(idOf(value), value);
  return next;
}

function withStep(
  steps: ReadonlyMap<string, ReadonlyMap<string, StepUpdate>>,
  step: StepUpdate,
): ReadonlyMap<string, ReadonlyMap<string, StepUpdate>> {
  const forExecution = new Map(steps.get(step.execution_id) ?? EMPTY_STEPS);
  // The highest attempt is already the one that arrives: a retry adds a row
  // rather than replacing one, and the gateway resolves "the step" to the
  // latest attempt before building the frame. So this replaces rather than
  // comparing `attempt`, which would be a second opinion about the same
  // question.
  forExecution.set(step.step_key, step);
  const next = new Map(steps);
  next.set(step.execution_id, forExecution);
  return next;
}

function withEvent(recent: readonly RawEvent[], event: RawEvent): readonly RawEvent[] {
  // **By id, never by cursor.** Publication is at-least-once, so a repeat is
  // expected rather than exceptional - and the raw feed is the one place it is
  // visible, because every other frame is an upsert that a repeat lands on
  // identically.
  //
  // A cursor cannot do this job. One row yields several frames on one cursor,
  // so a cursor identifies a *row* and not an event; and a repeat of one event
  // carries the very cursor it carried the first time, so a filter on "a
  // cursor I have seen" cannot tell "this event again" from "another frame of
  // that row". The id can, because it is the only thing a repeat shares with
  // the original and nothing else shares at all.
  //
  // Scoped to the ring, which is the honest bound: a duplicate older than
  // `RECENT_EVENT_CAPACITY` reappears. How near the original a duplicate lands
  // depends on the socket, not on this module: a live socket shows none at all,
  // because the gateway drops a bus message at or below the last row it
  // handled, so duplicates reach a client only across a resume - and under the
  // cursor-minus-one resume rule S4 is to implement, that is one row.
  if (recent.some((seen) => seen.id === event.id)) return recent;
  const next = [event, ...recent];
  // Newest first, so eviction is the tail and the ring never reorders what it
  // keeps.
  return next.length > RECENT_EVENT_CAPACITY ? next.slice(0, RECENT_EVENT_CAPACITY) : next;
}
