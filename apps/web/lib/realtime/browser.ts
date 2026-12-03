/**
 * The two host adapters the socket client needs, and nothing else.
 *
 * `client.ts` reaches for no global - no `WebSocket`, no `setTimeout` - which
 * is what lets every rule it owns be a deterministic unit test. The price is
 * that something has to supply the real ones, and this is that something: two
 * functions, no decisions, kept apart so the rest of `lib/realtime/` stays
 * free of the browser.
 *
 * **Why `connect` takes handlers instead of returning the socket.** A real
 * `WebSocket` is not assignable to any interface declaring `onmessage` as
 * `((event: { data: unknown }) => void) | null`: under `strictFunctionTypes`
 * the parameter is contravariant, so `{ data: unknown }` would have to be
 * assignable to `MessageEvent`, and it is not. Handing the client's callbacks
 * *in* avoids the question entirely, and keeps `MessageEvent` - a DOM type -
 * on this side of the boundary.
 */

import type { CancelScheduled, SocketHandle, SocketHandlers } from "@/lib/realtime/client";

/**
 * Open a real WebSocket and wire it to the client's four callbacks.
 *
 * `close()` on a socket that is still connecting is legal and fires `onclose`,
 * which the client expects: it bumps its generation before closing, so the
 * event from a socket it has let go of is ignored rather than read as a
 * reason to reconnect.
 */
export function browserSocket(url: string, handlers: SocketHandlers): SocketHandle {
  const socket = new WebSocket(url);
  socket.onopen = () => handlers.onOpen();
  // The `data` only. A `MessageEvent` carries an origin, ports and a source
  // that no frame needs, and passing the event whole would put a DOM type in
  // the client's signature.
  socket.onmessage = (event: MessageEvent<unknown>) => handlers.onMessage(event.data);
  socket.onclose = () => handlers.onClose();
  socket.onerror = () => handlers.onError();
  return {
    send: (data) => socket.send(data),
    close: () => socket.close(),
  };
}

/**
 * The scheduler, as a timer.
 *
 * `ReturnType<typeof setTimeout>` rather than `number`, because this app is
 * compiled with both the DOM and Node type definitions present and the two
 * disagree about what a timer handle is. The cancel is idempotent, which the
 * client relies on: `clearTimeout` on an id that has already fired does
 * nothing.
 */
export function browserScheduler(delayMs: number, run: () => void): CancelScheduled {
  const timer: ReturnType<typeof setTimeout> = setTimeout(run, delayMs);
  return () => clearTimeout(timer);
}
