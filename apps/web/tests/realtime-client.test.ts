/**
 * The socket's lifecycle: when it mints, when it resumes and from where, when
 * it waits, and what it ignores.
 *
 * Every host dependency is injected, so none of this needs a browser, a timer
 * or a server: the socket is a fake whose `open`, `message` and `drop` are
 * called by hand, the scheduler records what was asked for instead of waiting
 * for it, and the jitter source is a constant. So the delays asserted below
 * are the exact numbers the client computed, not an approximation measured
 * against a clock.
 *
 * The fake closes the way a real socket does - `close()` fires `onClose` -
 * because that is what makes the stale-callback tests mean anything: the
 * client has to survive being told about a socket it has already let go of.
 */

import { describe, expect, it, vi } from "vitest";

import {
  createRealtimeClient,
  FATAL_STATUSES,
  RECONNECT_BASE_MS,
  RECONNECT_CAP_MS,
  type RealtimeClient,
  type SocketHandlers,
  type TicketResult,
} from "@/lib/realtime/client";
import { stepsOf } from "@/lib/realtime/store";

// ----------------------------------------------------------------- the rig ---

class FakeSocket {
  readonly sent: string[] = [];
  closed = 0;

  constructor(
    readonly url: string,
    private readonly handlers: SocketHandlers,
  ) {}

  send(data: string): void {
    this.sent.push(data);
  }

  /** A real socket fires `onclose` when you close it, so this one does too. */
  close(): void {
    this.closed += 1;
    this.handlers.onClose();
  }

  open(): void {
    this.handlers.onOpen();
  }

  message(data: unknown): void {
    this.handlers.onMessage(data);
  }

  /** The server or the network closing it, rather than us. */
  drop(): void {
    this.handlers.onClose();
  }

  error(): void {
    this.handlers.onError();
  }
}

interface Timer {
  readonly delay: number;
  readonly run: () => void;
  cancelled: boolean;
  /** Already run, so no longer waiting to happen. */
  fired: boolean;
}

interface Rig {
  readonly client: RealtimeClient;
  /** Milliseconds, advanced by hand. */
  clock: { value: number };
  readonly sockets: FakeSocket[];
  readonly timers: Timer[];
  readonly mints: string[];
  readonly fatals: unknown[];
  /** The ticket or refusal the next mint answers with. */
  queue(...results: readonly (TicketResult | Error)[]): void;
  /** Run the one pending timer, as a scheduler eventually would. */
  fire(): Promise<void>;
  /** Timers still waiting to happen: neither cancelled nor already run. */
  pending(): readonly Timer[];
  live(): Promise<FakeSocket>;
}

/** Three microtask ticks: enough for the mint's promise and its `then`. */
async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function ticket(value: string): TicketResult {
  return {
    ok: true,
    ticket: {
      ticket: value,
      expires_at: "2026-12-03T09:01:00Z",
      project_id: "p-1",
      stream_path: "/v1/ws/projects/p-1",
    },
  };
}

function rig(
  over: Partial<Parameters<typeof createRealtimeClient>[0]> = {},
  ...results: readonly (TicketResult | Error)[]
): Rig {
  const sockets: FakeSocket[] = [];
  const timers: Timer[] = [];
  const mints: string[] = [];
  const fatals: unknown[] = [];
  const pending: (TicketResult | Error)[] = [...results];
  const clock = { value: 0 };

  const client = createRealtimeClient({
    projectId: "p-1",
    wsUrl: "ws://localhost:8000",
    mint: async (projectId) => {
      mints.push(projectId);
      const next = pending.shift() ?? ticket(`ticket-${mints.length}`);
      if (next instanceof Error) throw next;
      return next;
    },
    connect: (url, handlers) => {
      const socket = new FakeSocket(url, handlers);
      sockets.push(socket);
      return socket;
    },
    schedule: (delay, run) => {
      const timer: Timer = { delay, run, cancelled: false, fired: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    // The jitter window is [50%, 100%] of the exponential, so 1 gives exactly
    // the exponential and makes the doubling assertable.
    random: () => 1,
    now: () => clock.value,
    onFatal: (error) => fatals.push(error),
    ...over,
  });

  const self: Rig = {
    client,
    clock,
    sockets,
    timers,
    mints,
    fatals,
    queue: (...next) => pending.push(...next),
    fire: async () => {
      const timer = self.pending().at(-1);
      if (timer === undefined) throw new Error("nothing was scheduled");
      timer.fired = true;
      timer.run();
      await flush();
    },
    pending: () => timers.filter((timer) => !timer.cancelled && !timer.fired),
    live: async () => {
      client.start();
      await flush();
      const socket = sockets.at(-1);
      if (socket === undefined) throw new Error("no socket was opened");
      socket.open();
      return socket;
    },
  };
  return self;
}

/** The query string of a socket URL, parsed. */
function query(url: string): URLSearchParams {
  return new URLSearchParams(url.slice(url.indexOf("?") + 1));
}

const AGENT_DELTA = (cursor: number, status = "working"): string =>
  JSON.stringify({
    type: "agent.updated",
    cursor,
    data: { id: "a-1", agent_key: "scribe", status },
  });

const STEP_DELTA = (cursor: number): string =>
  JSON.stringify({
    type: "step.updated",
    cursor,
    data: { execution_id: "e-1", step_key: "draft", status: "succeeded" },
  });

const EVENT_DELTA = (cursor: number, id: string): string =>
  JSON.stringify({ type: "event", cursor, data: { id, seq: cursor, type: "log.emitted" } });

const SNAPSHOT = (cursor: number): string =>
  JSON.stringify({
    type: "snapshot",
    cursor,
    data: {
      agents: [{ id: "a-1", agent_key: "scribe" }],
      workflows: [],
      connections: [],
      integrations: [],
      executions: [],
      approvals: [],
      world: { layout: null, placements: [] },
    },
  });

// --------------------------------------------------------------- the tests ---

describe("the handshake", () => {
  it("mints a ticket and opens the socket the API named", async () => {
    const it_ = rig({}, ticket("aaaa.bbbb.secret"));

    it_.client.start();
    await flush();

    expect(it_.mints).toEqual(["p-1"]);
    expect(it_.sockets).toHaveLength(1);
    const url = it_.sockets[0]?.url ?? "";
    // The origin is ours; the path is the ticket's own `stream_path`, so the
    // client is not pinned to a URL shape the API might change.
    expect(url.startsWith("ws://localhost:8000/v1/ws/projects/p-1?")).toBe(true);
    expect(query(url).get("ticket")).toBe("aaaa.bbbb.secret");
    // No cursor on a first connection: there is nothing to resume from, so a
    // snapshot is what it wants.
    expect(query(url).has("cursor")).toBe(false);
    expect(it_.client.getSnapshot().status).toBe("connecting");
  });

  it("is live once the socket opens, and applies the snapshot", async () => {
    const it_ = rig();
    const socket = await it_.live();

    expect(it_.client.getSnapshot().status).toBe("live");

    socket.message(SNAPSHOT(448_912));

    const snapshot = it_.client.getSnapshot();
    expect(snapshot.state.agents.get("a-1")?.agent_key).toBe("scribe");
    expect(snapshot.cursor).toBe(448_912);
  });

  it("trims a trailing slash off the configured origin", async () => {
    const it_ = rig({ wsUrl: "ws://localhost:8000/" });
    await it_.live();

    expect(it_.sockets[0]?.url.startsWith("ws://localhost:8000/v1/ws/")).toBe(true);
  });

  it("narrows the channels after opening, and says so only once", async () => {
    const it_ = rig({ channels: ["agents", "executions", "world"] });
    const socket = await it_.live();

    // An `unsubscribe` for the complement, because the server's default for a
    // new connection is every channel - and it cannot be narrowed before the
    // snapshot, which is sent before any client frame is read.
    expect(socket.sent).toHaveLength(1);
    expect(JSON.parse(socket.sent[0] ?? "{}")).toEqual({
      type: "unsubscribe",
      channels: ["workflows", "connections", "integrations", "approvals", "events"],
    });
  });

  it("keeps every channel, events included, when none are named", async () => {
    const socket = await rig().live();

    expect(socket.sent).toEqual([]);
  });
});

describe("reconnecting", () => {
  it("mints a fresh ticket for every connection", async () => {
    // A ticket is single-use and worth sixty seconds; `redeem` consumes the
    // row before it compares the secret, so there is no such thing as reusing
    // one.
    const it_ = rig({}, ticket("first"), ticket("second"));
    const socket = await it_.live();

    socket.drop();
    await it_.fire();

    expect(it_.mints).toEqual(["p-1", "p-1"]);
    expect(it_.sockets).toHaveLength(2);
    expect(query(it_.sockets[0]?.url ?? "").get("ticket")).toBe("first");
    expect(query(it_.sockets[1]?.url ?? "").get("ticket")).toBe("second");
  });

  it("resumes from one before the cursor it last saw", async () => {
    // The gateway replays rows with `seq > cursor` strictly, and one row can
    // produce several frames on one cursor. Resuming from the cursor itself
    // would never re-send the rest of a row that was delivered in part.
    const it_ = rig();
    const socket = await it_.live();
    socket.message(AGENT_DELTA(448_913));

    socket.drop();
    await it_.fire();

    expect(query(it_.sockets[1]?.url ?? "").get("cursor")).toBe("448912");
  });

  it("never asks for a negative cursor", async () => {
    const it_ = rig();
    const socket = await it_.live();
    socket.message(SNAPSHOT(0));

    socket.drop();
    await it_.fire();

    expect(query(it_.sockets[1]?.url ?? "").get("cursor")).toBe("0");
  });

  it("re-handshakes with no cursor at all after resync_required", async () => {
    const it_ = rig();
    const socket = await it_.live();
    socket.message(AGENT_DELTA(448_913));

    socket.message(JSON.stringify({ type: "resync_required", reason: "cursor_too_old" }));
    await it_.fire();

    // Asking again for the position just refused is the one thing that cannot
    // work, so the cursor is forgotten and a snapshot is requested.
    expect(query(it_.sockets[1]?.url ?? "").has("cursor")).toBe(false);
    expect(it_.client.getSnapshot().cursor).toBeNull();
  });

  it("schedules exactly one reconnect for a resync, not two", async () => {
    // The server closes the socket after `resync_required`, so the close
    // arrives as well - and without the generation bump each would take the
    // same decision.
    const it_ = rig();
    const socket = await it_.live();

    socket.message(JSON.stringify({ type: "resync_required", reason: "consumer_too_slow" }));
    socket.drop();

    expect(it_.pending()).toHaveLength(1);
  });

  it("schedules exactly one reconnect for a transport close", async () => {
    const it_ = rig();
    const socket = await it_.live();

    socket.error();
    socket.drop();

    // `onError` is deliberately silent: a transport error is always followed
    // by a close, and the close is the one that carries the decision.
    expect(it_.pending()).toHaveLength(1);
    expect(it_.client.getSnapshot().status).toBe("reconnecting");
  });

  it("explains a resync in words a view can show", async () => {
    const it_ = rig();
    const socket = await it_.live();

    socket.message(JSON.stringify({ type: "resync_required", reason: "consumer_too_slow" }));

    expect(it_.client.getSnapshot().failure).toBe("This page could not keep up with the stream");
  });

  it("passes an unrecognised resync reason through rather than guessing", async () => {
    const it_ = rig();
    const socket = await it_.live();

    socket.message(JSON.stringify({ type: "resync_required", reason: "a_later_reason" }));

    expect(it_.client.getSnapshot().failure).toBe("a_later_reason");
  });
});

describe("backoff", () => {
  it("doubles from the base and stops at the cap", async () => {
    const unwell = Array.from({ length: 9 }, () => ({
      ok: false as const,
      message: "nope",
      status: 503,
    }));
    const it_ = rig({}, ...unwell);

    it_.client.start();
    await flush();
    for (let i = 0; i < 8; i += 1) await it_.fire();

    // `random: () => 1` puts the jitter at the top of its window, so these are
    // the exponential values exactly: 500, 1000, 2000 … capped at 30 000.
    expect(it_.timers.map((timer) => timer.delay)).toEqual([
      RECONNECT_BASE_MS,
      1_000,
      2_000,
      4_000,
      8_000,
      16_000,
      RECONNECT_CAP_MS,
      RECONNECT_CAP_MS,
      RECONNECT_CAP_MS,
    ]);
  });

  it("jitters into the upper half of the window", async () => {
    const it_ = rig({ random: () => 0 }, { ok: false, message: "nope", status: 503 });

    it_.client.start();
    await flush();

    // Never zero: a herd of tabs retrying the instant a server comes back is
    // the thing a backoff exists to prevent.
    expect(it_.timers[0]?.delay).toBe(RECONNECT_BASE_MS / 2);
  });

  it("counts attempts while reconnecting, and clears the failure once live", async () => {
    const it_ = rig({}, { ok: false, message: "nope", status: 503 });

    it_.client.start();
    await flush();
    expect(it_.client.getSnapshot()).toMatchObject({ status: "reconnecting", attempt: 1 });

    await it_.fire();
    it_.sockets[0]?.open();

    // `attempt` is **not** cleared by opening - see the two tests below for
    // why - so what a view reads while live is the status and the absence of
    // a failure.
    expect(it_.client.getSnapshot()).toMatchObject({ status: "live", failure: null });
  });

  it("escalates across refusals that arrive on an open socket", async () => {
    // The gateway accepts a socket before every refusal it makes, so a client
    // that reset its count on open would never back off at all. Measured
    // before `RECONNECT_STABLE_MS` existed: 500ms, five loops running.
    const it_ = rig();
    it_.client.start();
    await flush();

    for (let i = 0; i < 5; i += 1) {
      const socket = it_.sockets.at(-1);
      socket?.open();
      socket?.message(JSON.stringify({ type: "resync_required", reason: "consumer_too_slow" }));
      await it_.fire();
    }

    expect(it_.timers.map((timer) => timer.delay)).toEqual([500, 1_000, 2_000, 4_000, 8_000]);
  });

  it("starts over after a connection that lasted", async () => {
    const it_ = rig();
    it_.client.start();
    await flush();

    // Two quick failures to escalate.
    for (let i = 0; i < 2; i += 1) {
      const socket = it_.sockets.at(-1);
      socket?.open();
      socket?.message(JSON.stringify({ type: "resync_required", reason: "consumer_too_slow" }));
      await it_.fire();
    }
    expect(it_.timers.map((timer) => timer.delay)).toEqual([500, 1_000]);

    // Then one that ran for a while before dropping.
    it_.sockets.at(-1)?.open();
    it_.clock.value += 60_000;
    it_.sockets.at(-1)?.drop();

    expect(it_.timers.at(-1)?.delay).toBe(500);
  });

  it("keeps escalating when a connection ends just short of lasting", async () => {
    const it_ = rig();
    it_.client.start();
    await flush();
    it_.sockets[0]?.open();
    it_.clock.value += 9_999;
    it_.sockets[0]?.drop();

    expect(it_.timers.at(-1)?.delay).toBe(500);

    await it_.fire();
    it_.sockets[1]?.open();
    it_.clock.value += 9_999;
    it_.sockets[1]?.drop();

    expect(it_.timers.at(-1)?.delay).toBe(1_000);
  });

  it("retries a refusal with no status at all", async () => {
    // A failure that never reached the API - `failure()` leaves `status`
    // absent for it - is the most retryable kind there is.
    const it_ = rig({}, { ok: false, message: "fetch failed" });

    it_.client.start();
    await flush();

    expect(it_.client.getSnapshot().status).toBe("reconnecting");
    expect(it_.timers).toHaveLength(1);
  });
});

describe("failures no retry can fix", () => {
  it("stops dead on 401, 403 and 404", async () => {
    for (const status of FATAL_STATUSES) {
      const it_ = rig({}, { ok: false, message: "Project not found", status });

      it_.client.start();
      await flush();

      expect(it_.client.getSnapshot().status, `status ${status}`).toBe("failed");
      expect(it_.client.getSnapshot().failure).toBe("Project not found");
      expect(it_.timers, `status ${status}`).toEqual([]);
      expect(it_.mints).toHaveLength(1);
      expect(it_.sockets).toEqual([]);
    }
  });

  it("hands a rejected mint to onFatal and stops", async () => {
    // `requireSession` redirects by throwing, so an expired session makes the
    // action reject rather than return. A client component rethrows it so Next
    // can navigate; retrying it would mint in a loop against a session that no
    // longer exists.
    const redirect = new Error("NEXT_REDIRECT");
    const it_ = rig({}, redirect);

    it_.client.start();
    await flush();

    expect(it_.fatals).toEqual([redirect]);
    expect(it_.client.getSnapshot().status).toBe("failed");
    expect(it_.timers).toEqual([]);
    expect(it_.sockets).toEqual([]);
  });

  it("survives an onFatal that throws, which is what unstable_rethrow does", async () => {
    const redirect = new Error("NEXT_REDIRECT");
    const it_ = rig(
      {
        onFatal: () => {
          throw redirect;
        },
      },
      redirect,
    );

    it_.client.start();
    await flush();

    // `fail` runs before `onFatal`, so the terminal state holds whatever the
    // consumer does - and the throw is caught, because a detached promise has
    // no framework boundary above it to turn one into a navigation.
    expect(it_.client.getSnapshot().status).toBe("failed");
    expect(it_.pending()).toEqual([]);
  });

  it("retries when constructing the socket itself throws", async () => {
    // A `ws://` URL on an `https://` page is the realistic cause. Retried
    // rather than fatal, because this client cannot tell it from a transport
    // that was briefly unavailable.
    let thrown = 0;
    const it_ = rig({
      connect: () => {
        thrown += 1;
        throw new Error("mixed content");
      },
    });

    it_.client.start();
    await flush();

    expect(thrown).toBe(1);
    expect(it_.client.getSnapshot()).toMatchObject({
      status: "reconnecting",
      failure: "mixed content",
    });
    expect(it_.pending()).toHaveLength(1);
  });

  it("stays stopped when start is called again", async () => {
    const it_ = rig({}, { ok: false, message: "gone", status: 404 });

    it_.client.start();
    await flush();
    it_.client.start();
    await flush();

    expect(it_.mints).toHaveLength(1);
  });
});

describe("frames", () => {
  it("applies several frames that share one cursor", async () => {
    // The rule the whole store exists to protect: an ingested step outcome is
    // `event` **and** `step.updated`, both on one `seq`.
    const it_ = rig();
    const socket = await it_.live();

    socket.message(EVENT_DELTA(448_918, "ev-1"));
    socket.message(STEP_DELTA(448_918));
    socket.message(AGENT_DELTA(448_918));

    const snapshot = it_.client.getSnapshot();
    expect(snapshot.state.recent.map((event) => event.id)).toEqual(["ev-1"]);
    expect(stepsOf(snapshot.state, "e-1").get("draft")?.status).toBe("succeeded");
    expect(snapshot.state.agents.get("a-1")?.status).toBe("working");
    expect(snapshot.cursor).toBe(448_918);
  });

  it("ignores an unknown or malformed frame without touching the state", async () => {
    const it_ = rig();
    const socket = await it_.live();
    socket.message(AGENT_DELTA(10));
    const before = it_.client.getSnapshot();

    for (const raw of [
      "not json at all",
      "null",
      "[]",
      '{"type":"world.updated","cursor":11,"data":{}}',
      '{"type":"approval.updated","cursor":11,"data":{}}',
      '{"type":"agent.updated","cursor":11,"data":{"no":"id"}}',
      '{"type":"agent.updated","cursor":"eleven","data":{"id":"a-1"}}',
      undefined,
      42,
    ]) {
      socket.message(raw);
    }

    // Same object, so a consumer does not even re-render - and the cursor did
    // not move, which is the part that would corrupt a later resume.
    expect(it_.client.getSnapshot()).toBe(before);
    expect(it_.client.getSnapshot().cursor).toBe(10);
  });

  it("keeps a refused ticket's reason when the server then closes", async () => {
    // The server sends `error` and *then* closes, so a close that overwrote
    // the reason would leave a view saying only that the connection dropped.
    const it_ = rig();
    const socket = await it_.live();

    socket.message(JSON.stringify({ type: "error", code: "invalid_ticket" }));
    socket.drop();

    expect(it_.client.getSnapshot()).toMatchObject({
      status: "reconnecting",
      failure: "The stream refused this page's ticket",
    });
  });

  it("records an error frame without dropping the stream", async () => {
    const it_ = rig();
    const socket = await it_.live();

    socket.message(JSON.stringify({ type: "error", code: "malformed_frame" }));

    expect(it_.client.getSnapshot().failure).toBe("malformed_frame");
    // Still live: one bad client frame is a client bug, not a reason to
    // reconnect, and the server leaves the socket open for those two codes.
    expect(it_.client.getSnapshot().status).toBe("live");
    expect(it_.timers).toEqual([]);
  });

  it("returns the same snapshot object while nothing changes", async () => {
    const it_ = rig();
    const socket = await it_.live();
    socket.message(EVENT_DELTA(5, "ev-1"));
    const before = it_.client.getSnapshot();

    socket.message(JSON.stringify({ type: "pong", server_time: "2026-12-03T09:00:00Z" }));
    socket.message(EVENT_DELTA(5, "ev-1"));

    // Required by `useSyncExternalStore`: a snapshot that is a new object every
    // time it is read renders forever.
    expect(it_.client.getSnapshot()).toBe(before);
  });
});

describe("sending", () => {
  it("sends a client frame while live and refuses to pretend otherwise", async () => {
    const it_ = rig();

    expect(it_.client.send({ type: "ping" })).toBe(false);

    const socket = await it_.live();
    expect(it_.client.send({ type: "ping" })).toBe(true);
    expect(socket.sent).toEqual([JSON.stringify({ type: "ping" })]);

    socket.drop();
    expect(it_.client.send({ type: "ping" })).toBe(false);
  });
});

describe("closing, and everything that arrives afterwards", () => {
  it("closes the socket, cancels the retry and says closed", async () => {
    const it_ = rig();
    const socket = await it_.live();
    socket.drop();
    expect(it_.timers[0]?.cancelled).toBe(false);

    it_.client.close();

    expect(it_.timers[0]?.cancelled).toBe(true);
    expect(it_.client.getSnapshot().status).toBe("closed");
  });

  it("closes the live socket it still holds", async () => {
    const it_ = rig();
    const socket = await it_.live();

    it_.client.close();

    expect(socket.closed).toBe(1);
  });

  it("is idempotent", async () => {
    const it_ = rig();
    const socket = await it_.live();

    it_.client.close();
    it_.client.close();
    it_.client.close();

    expect(socket.closed).toBe(1);
    expect(it_.client.getSnapshot().status).toBe("closed");
  });

  it("ignores everything a closed socket says next", async () => {
    const it_ = rig();
    const socket = await it_.live();
    socket.message(AGENT_DELTA(10));
    it_.client.close();
    const closed = it_.client.getSnapshot();

    // The socket below is entitled to go on talking: a queued message, its own
    // close event, even an open it never reported.
    socket.message(AGENT_DELTA(11, "blocked"));
    socket.drop();
    socket.open();
    await flush();

    expect(it_.client.getSnapshot()).toBe(closed);
    expect(it_.client.getSnapshot().status).toBe("closed");
    expect(it_.client.getSnapshot().state.agents.get("a-1")?.status).toBe("working");
    // And nothing was scheduled or minted on the way out.
    expect(it_.pending()).toEqual([]);
    expect(it_.mints).toHaveLength(1);
  });

  it("ignores a mint that resolves after the close", async () => {
    // The window that matters most: `close` during the handshake, with the
    // server action already in flight.
    const it_ = rig();
    it_.client.start();

    it_.client.close();
    await flush();

    expect(it_.sockets).toEqual([]);
    expect(it_.client.getSnapshot().status).toBe("closed");
  });

  it("ignores a superseded socket once the client has reconnected", async () => {
    const it_ = rig();
    const first = await it_.live();
    first.drop();
    await it_.fire();
    const second = it_.sockets[1];
    second?.open();
    second?.message(AGENT_DELTA(20, "idle"));

    // The replaced socket is still a live object with handlers on it.
    first.message(AGENT_DELTA(21, "error"));
    first.drop();

    expect(it_.client.getSnapshot().state.agents.get("a-1")?.status).toBe("idle");
    expect(it_.client.getSnapshot().cursor).toBe(20);
    expect(it_.pending()).toEqual([]);
  });

  it("stops notifying a listener that has unsubscribed", async () => {
    const it_ = rig();
    const listener = vi.fn();
    const socket = await it_.live();
    const stop = it_.client.subscribe(listener);

    socket.message(AGENT_DELTA(1));
    expect(listener).toHaveBeenCalledTimes(1);

    stop();
    socket.message(AGENT_DELTA(2));

    expect(listener).toHaveBeenCalledTimes(1);
  });
});
