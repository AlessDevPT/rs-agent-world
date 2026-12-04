/**
 * Which world the island panel shows, and when it may ask for a layout.
 *
 * The realtime store replaces `world` only when a snapshot arrives
 * (`store.ts`). A `world_*` write appends no `events` row, so the layout this
 * page just asked for never arrives as a frame. The HTTP body is held as an
 * override until the next snapshot or a resync, and it is not written back
 * into the store: the stream stays the stream.
 *
 * **Once.** An empty world asks once per mount. A refusal, a snapshot that
 * lands while the request is in flight, and a resync all leave the world
 * empty without asking again. The route is idempotent, so the next visit
 * lays out anything still unplaced; this one does not loop.
 *
 * **What "empty" is checked against.** The snapshot's world, after a frame
 * has been seen. The store's initial world is also empty, and `cursor` is
 * null until the first frame and again after `resync_required` — a null
 * cursor is not an empty island. A cursor of `0` is a real snapshot of a
 * project with no events. Deltas move the cursor and do not replace `world`,
 * so the override survives them: identity, not the cursor's value, is the
 * snapshot.
 */

export interface PlacedWorld {
  readonly placements: readonly unknown[];
}

export interface IslandLive<W> {
  /** The one auto-layout this mount will ask for has been started. */
  readonly asked: boolean;
  /** That ask has not answered yet. */
  readonly pending: boolean;
  /**
   * The realtime world object the ask was made against.
   * A different object is a snapshot. Compared by identity.
   */
  readonly base: W | null;
  /** The world the ask returned, while it still covers the stream. */
  readonly override: W | null;
  /** The ask's refusal, or null when it has not refused. */
  readonly failure: string | null;
}

export interface IslandObservation<W> {
  readonly world: W;
  /**
   * The client's resume cursor. Null before the first frame and after
   * `resync_required`. Distinct from `state.cursor`, which a resync does
   * not clear.
   */
  readonly cursor: number | null;
  readonly canArrange: boolean;
}

export interface IslandProjection<W> {
  readonly state: IslandLive<W>;
  /** The world the panel renders. */
  readonly shown: W;
  /** True only on the transition that starts the one request. */
  readonly start: boolean;
}

export type AutolayoutAnswer<W> =
  | { readonly ok: true; readonly world: W }
  | { readonly ok: false; readonly message: string };

export function initialIslandLive<W>(): IslandLive<W> {
  return {
    asked: false,
    pending: false,
    base: null,
    override: null,
    failure: null,
  };
}

function shownOf<W>(state: IslandLive<W>, obs: IslandObservation<W>): W {
  if (state.override !== null && state.base === obs.world && obs.cursor !== null) {
    return state.override;
  }
  return obs.world;
}

/**
 * Fold one observation of the stream.
 *
 * Returns the same `state` reference when nothing changed, so a caller that
 * setStates on a new reference does not re-render forever.
 */
export function projectIsland<W extends PlacedWorld>(
  state: IslandLive<W>,
  obs: IslandObservation<W>,
): IslandProjection<W> {
  // An override ends when the world object is replaced (a snapshot) or the
  // resume cursor is forgotten (a resync). A resync does not replace the
  // world, which is why the cursor is consulted at all. Pending asks keep
  // their base: the answer still has to know which world it was about.
  const cleared: IslandLive<W> =
    state.override !== null && (obs.cursor === null || obs.world !== state.base)
      ? { ...state, override: null, base: null }
      : state;

  const start =
    obs.canArrange && !cleared.asked && obs.cursor !== null && obs.world.placements.length === 0;

  if (!start) {
    return { state: cleared, shown: shownOf(cleared, obs), start: false };
  }

  const next: IslandLive<W> = {
    asked: true,
    pending: true,
    base: obs.world,
    override: null,
    failure: null,
  };
  return { state: next, shown: obs.world, start: true };
}

/**
 * Fold the auto-layout's answer.
 *
 * A snapshot or a resync that arrived while the request was in flight makes
 * the answer stale, and it is dropped. A second answer is ignored: `pending`
 * is the latch, and it is cleared by the first one.
 */
export function foldAutolayoutResult<W>(
  state: IslandLive<W>,
  obs: IslandObservation<W>,
  answer: AutolayoutAnswer<W>,
): IslandLive<W> {
  if (!state.pending) return state;
  if (!answer.ok) {
    return { ...state, pending: false, base: null, failure: answer.message };
  }
  if (obs.cursor === null || obs.world !== state.base) {
    return { ...state, pending: false, override: null, base: null };
  }
  return { ...state, pending: false, override: answer.world, failure: null };
}

/**
 * Apply an answer when React may not have committed the pending state yet.
 *
 * The panel records the ask and then waits. A promise that is already
 * resolved runs before that record is committed, so `current` can still be
 * the state from before the ask. `pending` is that record, and the answer
 * applies to it until `current` itself shows the ask.
 */
export function applyAutolayout<W>(
  current: IslandLive<W>,
  pending: IslandLive<W>,
  obs: IslandObservation<W>,
  answer: AutolayoutAnswer<W>,
): IslandLive<W> {
  return foldAutolayoutResult(current.asked ? current : pending, obs, answer);
}

/** What a thrown ask becomes. A redirect is rethrown by the caller first. */
export function autolayoutThrown(error: unknown): { readonly ok: false; readonly message: string } {
  const message =
    error instanceof Error && error.message !== ""
      ? error.message
      : "The island could not be laid out";
  return { ok: false, message };
}
