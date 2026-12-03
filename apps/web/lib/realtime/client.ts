/**
 * One project's socket: the ticket, the connection, and getting back on.
 *
 * The transport layer of `lib/realtime/`, and the only part with a lifecycle.
 * `frames.ts` says what a frame is, `store.ts` says what a frame does, and
 * this says *when* - when to mint, when to connect, when to resume and from
 * where, when to wait and how long. It parses nothing and applies nothing
 * itself: every message goes through `parseFrame` and then `applyFrame`, so
 * the rules those two modules own are not re-decided here.
 *
 * **Nothing host-specific is reached for.** No `WebSocket`, no `setTimeout`,
 * no `fetch`, no React, no `next/*`. The socket, the scheduler and the
 * randomness all arrive as options, which is what makes every rule below a
 * deterministic unit test rather than something that has to be watched in a
 * browser. S5 supplies the three adapters; this module is what it adapts to.
 *
 * **The handshake, and why the ticket is minted every single time.** A ticket
 * is worth sixty seconds and one connection - `redeem` consumes the row before
 * it compares the secret - so there is no such thing as reusing one. Every
 * attempt, first or fiftieth, starts with `POST …/ws-ticket` through the
 * server action, because that is the only place the access token exists. The
 * token never reaches this module and never reaches the browser.
 *
 * **Resume is `cursor - 1`, deliberately re-delivering a row.** The gateway
 * replays rows with `seq > cursor` strictly, and one row can produce several
 * frames on one cursor - an ingested step outcome is `event` *and*
 * `step.updated`. A socket dropped between those two would, resuming from the
 * cursor it last saw, never be sent the rest of that row. So it resumes from
 * one before and takes the whole row again: publication is at-least-once by
 * design, every entity delta is an idempotent whole-entity upsert, and the
 * raw feed suppresses the repeat by event id. One duplicated row is the price
 * of never losing half of one.
 *
 * **`resync_required` is the one case that must not resume.** It means the
 * cursor cannot be served - too old, or this consumer fell too far behind - so
 * the next connection asks for a fresh snapshot with no cursor at all, and
 * the cursor this client was holding is forgotten. Anything else would ask
 * again for the thing just refused.
 *
 * **What a failure means is read off the status, not off a flag.**
 * `ApiError.isRetryable` does not survive the server-action boundary -
 * `failure()` copies `status` and not that - so 401, 403 and 404 stop the
 * client dead and everything else is retried with a bounded, jittered
 * backoff. 404 is the refusal to expect for a project the caller cannot see;
 * 403 is unreachable on this route, since `realtime.subscribe` is `viewer` and
 * a non-member 404s first.
 */

import type { StreamTicket } from "@/lib/api/realtime";
import {
  CHANNELS,
  ERROR_INVALID_TICKET,
  isUnknownFrame,
  parseFrame,
  RESYNC_CONSUMER_TOO_SLOW,
  RESYNC_CURSOR_TOO_OLD,
  type Channel,
  type ClientFrame,
} from "@/lib/realtime/frames";
import { applyFrame, EMPTY_STATE, type RealtimeState } from "@/lib/realtime/store";

/** The first wait after a failure, in milliseconds. */
export const RECONNECT_BASE_MS = 500;
/** The longest wait between attempts. Doubling stops here. */
export const RECONNECT_CAP_MS = 30_000;
/**
 * How long a connection has to last before the next failure is treated as a
 * fresh one rather than a continuation.
 *
 * **This is what makes the backoff actually back off**, and it is measured at
 * the end of a connection rather than at its start. The gateway *accepts* a
 * socket before every refusal it makes - a refused ticket, `resync_required`,
 * an internal error all arrive on an open socket - so resetting the count when
 * a socket opened would reset it on the very failures the backoff is for. A
 * consumer the server keeps dropping for `consumer_too_slow` would then
 * re-snapshot and mint a ticket twice a second, for as long as the page was
 * open. Measured before this existed: five loops, 500ms every time.
 */
export const RECONNECT_STABLE_MS = 10_000;
/** Statuses that mean trying again cannot help. */
export const FATAL_STATUSES: readonly number[] = [401, 403, 404];

/**
 * Where the client has got to.
 *
 * `failed` and `closed` are both terminal and are not the same fact:
 * `failed` is the server refusing in a way no retry can fix, and `closed` is
 * the consumer having asked to stop. A view says different things about them.
 */
export type ConnectionStatus =
  | "idle"
  | "connecting"
  | "live"
  | "reconnecting"
  | "failed"
  | "closed";

/**
 * What a consumer reads. One object, replaced whenever anything in it changes
 * and **returned by reference when nothing has**, which is what
 * `useSyncExternalStore` needs to avoid re-rendering forever.
 */
export interface RealtimeSnapshot {
  readonly state: RealtimeState;
  readonly status: ConnectionStatus;
  /** Consecutive failed attempts. 0 while live. */
  readonly attempt: number;
  /** The last failure's sentence, or null. Never a ticket. */
  readonly failure: string | null;
  /**
   * The highest cursor this connection has seen, or null before the first
   * frame. The resume position is derived from it and is one lower.
   */
  readonly cursor: number | null;
}

/** What the client needs from a socket. Deliberately four methods' worth. */
export interface SocketHandlers {
  readonly onOpen: () => void;
  /** The message's `data`, unparsed - a string in every real transport. */
  readonly onMessage: (data: unknown) => void;
  readonly onClose: () => void;
  readonly onError: () => void;
}

export interface SocketHandle {
  send(data: string): void;
  close(): void;
}

/**
 * The mint's three outcomes, structurally.
 *
 * Deliberately **not** imported from `@/app/actions`: that module is
 * `"use server"` and importing it here would pull the server into a module
 * that has to run in a browser and in a bare Node test. The shape is what
 * `ActionResult<{ ticket: StreamTicket }>` already satisfies, so S5 can pass
 * `mintStreamTicketAction` straight in.
 *
 * The third outcome is not in this type because it is not a value: the action
 * *rejects* when `requireSession` redirects, and that is what `onFatal` is
 * for.
 */
export type TicketResult =
  | { readonly ok: true; readonly ticket: StreamTicket }
  | { readonly ok: false; readonly message: string; readonly status?: number | undefined };

/** Cancels a scheduled callback. Calling it twice must be harmless. */
export type CancelScheduled = () => void;

export interface RealtimeClientOptions {
  readonly projectId: string;
  /**
   * The origin half of the socket URL - `publicEnv.wsUrl`. The path half is
   * the ticket's own `stream_path`, so this client is not pinned to a URL
   * shape the API might change.
   */
  readonly wsUrl: string;
  /** `mintStreamTicketAction`, injected so a test needs no server. */
  readonly mint: (projectId: string) => Promise<TicketResult>;
  readonly connect: (url: string, handlers: SocketHandlers) => SocketHandle;
  readonly schedule: (delayMs: number, run: () => void) => CancelScheduled;
  /**
   * Which channels to keep. Default: all of them, which is also the server's
   * default for a new connection.
   *
   * **It is honoured by an `unsubscribe` after the socket opens, and that is
   * later than it sounds.** The gateway sends the snapshot - or the replay -
   * before it reads a single client frame, so the first batch arrives
   * whatever this says. Narrowing takes effect from the next row on. Nothing
   * is filtered locally, because the wire frame does not carry its channel:
   * the mapping from frame type to channel lives in the gateway, and
   * re-deriving it here would be inventing protocol.
   */
  readonly channels?: readonly Channel[];
  /** Jitter source. `Math.random` by default; injected to pin a test. */
  readonly random?: () => number;
  /**
   * Milliseconds, for one purpose only: deciding whether the connection that
   * just ended had lasted (`RECONNECT_STABLE_MS`). `Date.now` by default.
   * Nothing here reads a wall-clock date, so a monotonic source is equally
   * welcome.
   */
  readonly now?: () => number;
  /**
   * Called with a value the mint *rejected* with, after the client has
   * already moved to `failed` and scheduled nothing.
   *
   * This exists for one case: `requireSession` redirects by throwing, so an
   * expired session makes the action reject rather than return. It is **not**
   * turned into an ordinary failure and retried, because retrying a redirect
   * would mean minting in a loop against a session that no longer exists.
   *
   * **What a consumer should do in here is navigate, not rethrow.** Passing
   * `unstable_rethrow` is safe - a throw is caught at the call site - but by
   * inspection it accomplishes nothing: the mint runs in a promise this
   * client detached, and a throw there has no Next boundary above it to turn
   * a redirect into a navigation. Whether Next can be made to honour one from
   * here is unverified and is S5's to settle; until it does, `onFatal` should
   * act, for example by routing to sign-in itself.
   */
  readonly onFatal?: (error: unknown) => void;
}

export interface RealtimeClient {
  /** Mint, connect, and keep connected. Safe to call twice; the second is a no-op. */
  start(): void;
  /** Register for changes. Returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
  getSnapshot(): RealtimeSnapshot;
  /**
   * Send a client frame if the socket is open. False when it is not, so a
   * caller can tell "sent" from "dropped" rather than assuming.
   */
  send(frame: ClientFrame): boolean;
  /**
   * Stop for good: cancel any pending retry, close the socket, and ignore
   * everything either of them says afterwards. Idempotent.
   */
  close(): void;
}

export function createRealtimeClient(options: RealtimeClientOptions): RealtimeClient {
  const random = options.random ?? Math.random;
  const now = options.now ?? Date.now;
  const keep = options.channels ?? CHANNELS;
  const drop = CHANNELS.filter((channel) => !keep.includes(channel));

  const listeners = new Set<() => void>();

  let state: RealtimeState = EMPTY_STATE;
  let status: ConnectionStatus = "idle";
  let attempt = 0;
  let failure: string | null = null;
  let cursor: number | null = null;

  let socket: SocketHandle | null = null;
  /** When the current connection opened, or null if none is open. */
  let liveSince: number | null = null;
  let cancelRetry: CancelScheduled | null = null;
  let snapshot: RealtimeSnapshot | null = null;
  /**
   * Which connection is current. Incremented by every new attempt and by
   * `close`, and checked by every callback before it does anything - a socket
   * that has been replaced or closed still has handlers, and a message or a
   * close event arriving from one of them must not touch this client's state
   * or schedule a reconnect. That is the whole of the stale-callback
   * protection, and it is one integer because the alternative - unhooking
   * handlers - is not something every transport lets you do reliably.
   */
  let generation = 0;

  function publish(): void {
    snapshot = null;
    for (const listener of listeners) listener();
  }

  function getSnapshot(): RealtimeSnapshot {
    snapshot ??= { state, status, attempt, failure, cursor };
    return snapshot;
  }

  /**
   * Assigns, and does not notify. Every caller changes two or three fields at
   * once and publishes when it has finished, so a listener never sees a half
   * -applied transition - a status of `reconnecting` with the old `attempt`,
   * say.
   */
  function setStatus(next: ConnectionStatus): void {
    status = next;
  }

  function url(ticket: StreamTicket, from: number | null): string {
    const origin = options.wsUrl.replace(/\/+$/, "");
    const query = new URLSearchParams({ ticket: ticket.ticket });
    // The connect-time form of `resume`. A socket cannot decline the snapshot
    // that arrives immediately on connect, so a client that already has state
    // says so in the URL instead of being sent one it would discard.
    if (from !== null) query.set("cursor", String(from));
    return `${origin}${ticket.stream_path}?${query.toString()}`;
  }

  /** The resume position, which is one before what we have seen. */
  function resumeFrom(): number | null {
    return cursor === null ? null : Math.max(0, cursor - 1);
  }

  function backoff(): number {
    // Doubling, capped, then jittered into the upper half of the window. Full
    // jitter down to zero would let a thundering herd of tabs retry instantly
    // after a server restart, which is the thing the backoff is for.
    const exponential = Math.min(RECONNECT_CAP_MS, RECONNECT_BASE_MS * 2 ** (attempt - 1));
    return Math.round(exponential * (0.5 + random() * 0.5));
  }

  function retry(reason: string): void {
    failure = reason;
    // A connection that lasted is treated as a fresh start, so a socket that
    // ran for an hour and then dropped waits half a second rather than
    // whatever the last bad patch escalated to. One that was refused moments
    // after opening keeps escalating - see `RECONNECT_STABLE_MS`.
    const lasted = liveSince !== null && now() - liveSince >= RECONNECT_STABLE_MS;
    liveSince = null;
    if (lasted) attempt = 0;
    attempt += 1;
    setStatus("reconnecting");
    publish();
    const mine = generation;
    cancelRetry = options.schedule(backoff(), () => {
      cancelRetry = null;
      if (mine !== generation) return;
      open();
    });
  }

  function fail(reason: string): void {
    failure = reason;
    setStatus("failed");
    publish();
  }

  function open(): void {
    generation += 1;
    const mine = generation;
    setStatus("connecting");
    publish();

    void options.mint(options.projectId).then(
      (result) => {
        if (mine !== generation) return;
        if (!result.ok) {
          const fatal = result.status !== undefined && FATAL_STATUSES.includes(result.status);
          if (fatal) fail(result.message);
          else retry(result.message);
          return;
        }
        try {
          connect(mine, result.ticket);
        } catch (error) {
          // Constructing the socket threw rather than failing later - a
          // `ws://` URL on an `https://` page is the realistic cause. Retried
          // rather than fatal, because this client cannot tell that case from
          // a transport that was momentarily unavailable; the bounded backoff
          // is what keeps a cause that will never resolve to one attempt
          // every thirty seconds.
          retry(error instanceof Error ? error.message : "The socket could not be opened");
        }
      },
      (error: unknown) => {
        if (mine !== generation) return;
        // A rejection, not a refusal: `requireSession` redirects by throwing.
        //
        // `fail` runs **first**, so the client is already in a consistent
        // terminal state whatever `onFatal` does - and what it does is throw,
        // if it is `unstable_rethrow`. That throw is caught here rather than
        // left to become an unhandled rejection: see `onFatal`'s own note for
        // why a throw from this far down the stack reaches nothing.
        fail(error instanceof Error ? error.message : "The stream could not be opened");
        try {
          options.onFatal?.(error);
        } catch {
          // Swallowed deliberately. There is no framework boundary above a
          // detached promise to catch it, so the alternative is a console
          // error and nothing else; the state is already right.
        }
      },
    );
  }

  function connect(mine: number, ticket: StreamTicket): void {
    const from = resumeFrom();
    // `let`, and the narrowing below, because a transport is free to open
    // synchronously inside `connect` - a fake in a test certainly is - and
    // `onOpen` would then run before this assignment. The catch-up after the
    // call covers that case rather than leaving it to luck.
    let handle: SocketHandle | null = null;

    function narrowChannels(): void {
      if (drop.length === 0 || handle === null) return;
      handle.send(JSON.stringify({ type: "unsubscribe", channels: drop } satisfies ClientFrame));
    }

    handle = options.connect(url(ticket, from), {
      onOpen: () => {
        if (mine !== generation) return;
        // `attempt` is deliberately **not** cleared here. The gateway accepts
        // a socket before every refusal it makes, so clearing it on open
        // would clear it on exactly the failures the backoff exists for.
        // `retry` clears it when a connection turns out to have lasted.
        liveSince = now();
        failure = null;
        setStatus("live");
        publish();
        narrowChannels();
      },
      onMessage: (data) => {
        if (mine !== generation) return;
        receive(data);
      },
      onClose: () => {
        if (mine !== generation) return;
        // An ordinary close: the server restarted, a proxy timed out, the
        // laptop slept. Reconnect from where we were, which is the case
        // `cursor - 1` exists for.
        //
        // A reason this connection already recorded wins, because it is the
        // specific one: the server sends `error`/`invalid_ticket` and *then*
        // closes, so overwriting it here would leave a view saying only that
        // the connection dropped.
        abandon();
        retry(failure ?? "The live connection dropped");
      },
      onError: () => {
        if (mine !== generation) return;
        // Deliberately silent. A transport error is always followed by a
        // close, and handling both would schedule two reconnects for one
        // failure; the close is the one that carries the decision.
      },
    });
    socket = handle;
    if (status === "live") narrowChannels();
  }

  function receive(data: unknown): void {
    const frame = parseFrame(data);
    if (isUnknownFrame(frame)) {
      // Not an error, and not a reason to drop the stream: a newer server may
      // send a frame this page has never heard of, and `applyFrame` would
      // return the same state anyway. Nothing is published.
      return;
    }

    if (frame.type === "resync_required") {
      // The cursor is forgotten *before* the reconnect, so the next attempt
      // asks for a snapshot rather than for the position just refused.
      cursor = null;
      const reason =
        frame.reason === RESYNC_CURSOR_TOO_OLD
          ? "The stream fell too far behind to catch up"
          : frame.reason === RESYNC_CONSUMER_TOO_SLOW
            ? "This page could not keep up with the stream"
            : frame.reason;
      // Abandoned rather than merely closed: the server closes the socket
      // after this frame too, and without bumping the generation first that
      // close would schedule a *second* reconnect for the same event.
      abandon();
      retry(reason);
      return;
    }

    if (frame.type === "error") {
      // Recorded, not acted on. `invalid_ticket` is followed by the server
      // closing the socket, so the reconnect is `onClose`'s - and it will mint
      // a fresh ticket, which is the right answer for one that was a moment
      // too old or already spent. `malformed_frame` and `unknown_frame` leave
      // the socket open and are this client's own bug; the code is the whole
      // of what is worth reporting for those, since only a developer can act
      // on one.
      failure =
        frame.code === ERROR_INVALID_TICKET ? "The stream refused this page's ticket" : frame.code;
      publish();
      return;
    }

    const next = applyFrame(state, frame);
    const observed = "cursor" in frame ? frame.cursor : null;
    const moved = observed !== null && (cursor === null || observed > cursor);
    if (moved) cursor = observed;
    // Nothing changed at all - a `pong`, or a duplicate event on a cursor
    // already reached - so no listener is woken.
    if (next === state && !moved) return;
    state = next;
    publish();
  }

  /**
   * Let go of the current socket: every callback it still owns becomes stale,
   * and it is asked to close.
   *
   * The generation bump is what makes "one failure, one reconnect" true. A
   * socket's own `close` event arrives after this, and so does anything
   * already queued on it; without the bump, each of those would take the same
   * decision again.
   */
  function abandon(): void {
    generation += 1;
    closeSocket();
  }

  function closeSocket(): void {
    const handle = socket;
    socket = null;
    if (handle !== null) {
      try {
        handle.close();
      } catch {
        // A socket that throws on close is already gone; there is nothing
        // this client could do about it and nothing it needs from it.
      }
    }
  }

  return {
    start(): void {
      if (status !== "idle") return;
      open();
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    getSnapshot,

    send(frame: ClientFrame): boolean {
      if (socket === null || status !== "live") return false;
      socket.send(JSON.stringify(frame));
      return true;
    },

    close(): void {
      if (status === "closed") return;
      // Bumped first, so anything already in flight - a mint that resolves in
      // a moment, a close event from the socket below - finds itself stale.
      generation += 1;
      cancelRetry?.();
      cancelRetry = null;
      closeSocket();
      attempt = 0;
      setStatus("closed");
      publish();
    },
  };
}
