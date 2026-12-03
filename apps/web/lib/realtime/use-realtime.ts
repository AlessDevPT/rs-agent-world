"use client";

/**
 * One project's live state, for the React tree under it.
 *
 * The last layer of `lib/realtime/` and deliberately the thinnest: the
 * provider builds the client, hands it the host adapters, starts it on mount,
 * closes it on unmount, and publishes it; the two hooks read it. Every
 * judgement - what a frame does, when to resume and from where, how long to
 * wait - was made in `store.ts` and `client.ts`, which have 73 tests between
 * them and need no renderer to run.
 *
 * **One socket per project per tab, which is what the protocol asks for.**
 * `docs/03-API.md` §6 states it as a guarantee, and a plain hook cannot keep
 * it: each call would build its own client, so two components watching one
 * project would open two sockets, mint two tickets and write two audit rows.
 * The client therefore lives in a context with exactly one owner, and
 * `useRealtime` reads it rather than making one. A component that calls
 * `useRealtime` with no provider above it is a mistake this module refuses
 * loudly rather than papering over with a second socket.
 *
 * **Nothing in this file is covered by a test, and that is the standing
 * constraint rather than an omission.** The Vitest environment is `node`,
 * there is no DOM and no Testing Library, so no component and no hook in this
 * codebase is reachable from a test - the same reason `lib/agents/` holds the
 * agent form's rules while the component holds only inputs and a ref. So this
 * file is kept to plumbing a reader can check by eye, and anything that could
 * be wrong in an interesting way belongs one layer down.
 *
 * **`useSyncExternalStore`, not `useState` plus a subscription.** The client
 * already is an external store, and this is the hook built for one: it reads
 * through a render-safe path, cannot tear under concurrent rendering, and -
 * the practical half - re-renders only when `getSnapshot` returns a different
 * object. That is why the client returns the *same* snapshot object for a
 * frame that changed nothing, and why a Zustand store would be a dependency
 * buying what React already provides here.
 *
 * **`createElement` rather than JSX, and so a `.ts` file.** The provider
 * renders no markup at all - one context element around its children - and
 * every other module under `lib/` is `.ts`. One call is not worth being the
 * directory's first `.tsx`.
 *
 * **`mint` is an argument, because `lib/` does not import `app/`.** Every
 * other module under `lib/` is imported *by* the app and imports nothing from
 * it, and a `"use server"` module pulled in here would also make this file
 * unloadable in a bare Node test. So the component in `app/` passes
 * `mintStreamTicketAction`, the same way `client.ts` already takes every host
 * dependency as an option.
 */

import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactElement,
  type ReactNode,
} from "react";

import { browserScheduler, browserSocket } from "@/lib/realtime/browser";
import {
  createRealtimeClient,
  type RealtimeClient,
  type RealtimeSnapshot,
  type TicketResult,
} from "@/lib/realtime/client";
import type { Channel } from "@/lib/realtime/frames";
import { EMPTY_STATE } from "@/lib/realtime/store";

export interface RealtimeProviderProps {
  readonly projectId: string;
  /**
   * The origin to connect to - `publicEnv.wsUrl` in this app. Passed rather
   * than read here so a page can point a preview somewhere else without this
   * module knowing about environments.
   */
  readonly wsUrl: string;
  /**
   * `mintStreamTicketAction`. Called once per connection attempt, because a
   * ticket is single-use and worth sixty seconds.
   */
  readonly mint: (projectId: string) => Promise<TicketResult>;
  /**
   * Which channels to keep. Every one by default, `events` included.
   *
   * Read inside the effect that owns the socket, and watched by its
   * *contents* rather than its identity - so a caller may pass a literal
   * without each render tearing the socket down and minting another ticket.
   */
  readonly channels?: readonly Channel[];
  /**
   * Called when the mint *rejects* rather than refusing, after the client has
   * already gone to `failed`.
   *
   * **Nothing is needed here for the expected case, and this is why.** A
   * rejected mint means `requireSession` redirected, and Next handles that
   * itself: `server-action-reducer.js` reads the response's
   * `x-action-redirect` header, sets `canonicalUrl` to the new location, and
   * *then* rejects the action's promise - "if the action triggered a redirect,
   * the action promise will be rejected", in its own words at line 264 of
   * `next@15.5.28`. So the navigation has already happened by the time this
   * is called, and `unstable_rethrow` would rethrow a redirect that has been
   * acted on.
   *
   * What is left for a consumer is the unexpected case - a transport or
   * encoding failure in the action call itself, which arrives here as an
   * ordinary `Error`. Show it, or refresh, as the page prefers.
   */
  readonly onFatal?: (error: unknown) => void;
  readonly children: ReactNode;
}

/** The handle, for the things a snapshot cannot do. */
export interface RealtimeConnection {
  /**
   * The live client, or null before the first one exists - which is the first
   * render, and the render after a project switch.
   *
   * Here for the two consumers that need more than a React render: a control
   * that sends a client frame, and a renderer that has to subscribe *outside*
   * React's render cycle, which is what `01-ARCHITECTURE.md` §5.5 asks of the
   * Phaser bridge. Such a subscriber calls `client.subscribe` itself and must
   * drop its subscription when this value changes.
   */
  readonly client: RealtimeClient | null;
  /**
   * Throw the current client away and build another.
   *
   * The only way back from `failed`, which is terminal by design: a 404 for a
   * project the viewer cannot see should not be retried on a timer, and a
   * session that has gone needs a new one rather than another attempt. So a
   * Retry control calls this, and nothing retries a fatal refusal by itself.
   */
  readonly restart: () => void;
}

/** What a server render shows: the shape of having nothing yet. */
const SERVER_SNAPSHOT: RealtimeSnapshot = {
  state: EMPTY_STATE,
  status: "idle",
  attempt: 0,
  failure: null,
  cursor: null,
};

/** Stable by identity, which `useSyncExternalStore` requires of both. */
function serverSnapshot(): RealtimeSnapshot {
  return SERVER_SNAPSHOT;
}

function noopSubscribe(): () => void {
  return () => undefined;
}

/**
 * `undefined` means "no provider above this component" and is kept distinct
 * from a value whose `client` is null, which means "the provider is here and
 * the socket is not open yet". The first is a bug; the second is a moment.
 */
const RealtimeContext = createContext<RealtimeConnection | undefined>(undefined);

interface Held {
  readonly projectId: string;
  readonly client: RealtimeClient;
}

export function RealtimeProvider(props: RealtimeProviderProps): ReactElement {
  const [held, setHeld] = useState<Held | null>(null);
  const [generation, setGeneration] = useState(0);

  // Read inside the effect without being part of what re-runs it: a caller
  // that passes an inline arrow or array must not cost a reconnect per
  // render. The *contents* of `channels` do re-run it, through `channelKey`.
  const latest = useRef(props);
  latest.current = props;

  const { projectId, children } = props;
  const channelKey = props.channels?.join(",") ?? "";

  useEffect(() => {
    // Built in the effect rather than during render, so React's development
    // double-mount - mount, unmount, mount again, with no re-render between -
    // gets a fresh client on the second pass instead of calling `start()` on
    // the one its own cleanup just closed.
    const client = createRealtimeClient({
      projectId,
      wsUrl: latest.current.wsUrl,
      mint: latest.current.mint,
      connect: browserSocket,
      schedule: browserScheduler,
      ...(latest.current.channels === undefined ? {} : { channels: latest.current.channels }),
      onFatal: (error: unknown) => latest.current.onFatal?.(error),
    });

    setHeld({ projectId, client });
    client.start();
    return () => {
      client.close();
    };
    // `channelKey` stands in for `channels`; `generation` is what `restart`
    // moves; everything else is a ref.
  }, [projectId, channelKey, generation]);

  const restart = useCallback(() => {
    setGeneration((previous) => previous + 1);
  }, []);

  // **The project is checked, not assumed.** On a switch, this render happens
  // before the effect that replaces the client, so `held` still points at the
  // previous project - and painting project A's agents under project B's id,
  // even for one frame, is the one mistake in this file that would look like
  // a tenancy bug.
  const client = held !== null && held.projectId === projectId ? held.client : null;

  // A new object only when the client or the restart changes, so a consumer
  // of `useRealtimeConnection` is not woken by every frame - the snapshot is
  // what moves per frame, and that is read through its own hook.
  const value = useMemo<RealtimeConnection>(() => ({ client, restart }), [client, restart]);

  return createElement(RealtimeContext.Provider, { value }, children);
}

/**
 * This project's live state. Re-renders when, and only when, something in it
 * changed.
 */
export function useRealtime(): RealtimeSnapshot {
  const connection = useRealtimeConnection();
  const client = connection.client;

  return useSyncExternalStore(
    client === null ? noopSubscribe : client.subscribe,
    client === null ? serverSnapshot : client.getSnapshot,
    serverSnapshot,
  );
}

/**
 * The client itself, and the way to replace it.
 *
 * Throws when there is no provider above, rather than quietly returning an
 * empty state: a missing provider means this component will show a project as
 * permanently idle, and discovering that from a blank island is far worse
 * than discovering it from a sentence naming the fix.
 */
export function useRealtimeConnection(): RealtimeConnection {
  const connection = useContext(RealtimeContext);
  if (connection === undefined) {
    throw new Error(
      "useRealtime needs a <RealtimeProvider projectId=… wsUrl=… mint=…> above it. " +
        "One provider per project owns the socket; a hook that opened its own would " +
        "give the project a second connection and a second ticket.",
    );
  }
  return connection;
}
