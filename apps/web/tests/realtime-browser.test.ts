/**
 * The two host adapters, against a fake `WebSocket` and the real timer.
 *
 * Small, and the only part of S5 a `node` environment can reach at all - the
 * hook needs a renderer this repository deliberately does not have. They are
 * worth testing anyway, because they are the one place where a typo wires
 * `onclose` to the wrong callback and every rule the client tests prove
 * becomes unreachable in a browser.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { browserScheduler, browserSocket } from "@/lib/realtime/browser";
import type { SocketHandlers } from "@/lib/realtime/client";

class FakeWebSocket {
  static last: FakeWebSocket | null = null;

  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  readonly sent: string[] = [];
  closed = 0;

  constructor(readonly url: string) {
    FakeWebSocket.last = this;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed += 1;
  }
}

function handlers(): { calls: string[]; handlers: SocketHandlers } {
  const calls: string[] = [];
  return {
    calls,
    handlers: {
      onOpen: () => calls.push("open"),
      onMessage: (data) => calls.push(`message:${String(data)}`),
      onClose: () => calls.push("close"),
      onError: () => calls.push("error"),
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  FakeWebSocket.last = null;
});

describe("browserSocket", () => {
  it("opens the url it was given and wires each event to its own callback", () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const rig = handlers();

    browserSocket("ws://localhost:8000/v1/ws/projects/p-1?ticket=abc", rig.handlers);
    const socket = FakeWebSocket.last;

    expect(socket?.url).toBe("ws://localhost:8000/v1/ws/projects/p-1?ticket=abc");

    socket?.onopen?.();
    socket?.onmessage?.({ data: '{"type":"pong"}' });
    socket?.onerror?.();
    socket?.onclose?.();

    // Each in its own place: an `onclose` wired to `onError` would leave the
    // client waiting for a reconnect it never schedules.
    expect(rig.calls).toEqual(["open", 'message:{"type":"pong"}', "error", "close"]);
  });

  it("passes the message's data and not the event", () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);
    const received: unknown[] = [];

    browserSocket("ws://x/y", {
      onOpen: () => undefined,
      onMessage: (data) => received.push(data),
      onClose: () => undefined,
      onError: () => undefined,
    });
    FakeWebSocket.last?.onmessage?.({ data: "the frame" });

    // The frame is the `data`. Handing the event whole would put a DOM type
    // in the client's signature, which is the thing this adapter exists to
    // keep out.
    expect(received).toEqual(["the frame"]);
  });

  it("sends and closes through to the socket", () => {
    vi.stubGlobal("WebSocket", FakeWebSocket);

    const handle = browserSocket("ws://x/y", handlers().handlers);
    handle.send('{"type":"ping"}');
    handle.close();

    expect(FakeWebSocket.last?.sent).toEqual(['{"type":"ping"}']);
    expect(FakeWebSocket.last?.closed).toBe(1);
  });
});

describe("browserScheduler", () => {
  it("runs the callback after the delay", async () => {
    const run = vi.fn();

    browserScheduler(0, run);
    await new Promise((resolve) => setTimeout(resolve, 2));

    expect(run).toHaveBeenCalledTimes(1);
  });

  it("does not run a cancelled callback, and cancelling twice is harmless", async () => {
    const run = vi.fn();

    const cancel = browserScheduler(0, run);
    cancel();
    cancel();
    await new Promise((resolve) => setTimeout(resolve, 2));

    // The client calls the cancel on `close` without knowing whether the
    // timer has already fired, so a second call has to be a no-op.
    expect(run).not.toHaveBeenCalled();
  });
});
