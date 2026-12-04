"use client";

import Link from "next/link";
import { unstable_rethrow } from "next/navigation";
import { useEffect, useRef, useState } from "react";

import type { WorldView } from "@/lib/api/world";
import { islandAccess, type IslandCan } from "@/lib/island/capabilities";
import {
  applyAutolayout,
  autolayoutThrown,
  initialIslandLive,
  projectIsland,
  type AutolayoutAnswer,
  type IslandLive,
  type IslandObservation,
} from "@/lib/island/live-world";
import type { TicketResult } from "@/lib/realtime/client";
import { RealtimeProvider, useRealtime } from "@/lib/realtime/use-realtime";

type Autolayout = (
  projectId: string,
) => Promise<
  | { readonly ok: true; readonly world: WorldView }
  | { readonly ok: false; readonly message: string }
>;

/**
 * The island, before it has a scene.
 *
 * Counts and the connection, from the live stream. When the viewer may
 * arrange and the snapshot has no placements, one auto-layout is asked for
 * and its body covers the stream until the next snapshot or a resync.
 * Every decision in that sentence is `projectIsland` /
 * `applyAutolayout`; this component holds the provider, a ref and the
 * markup.
 *
 * **The effect does not cancel the request on cleanup.** Strict mode runs
 * the effect, cleans it up and runs it again, and the ref already records
 * that the one request was started. Cancelling the first promise would drop
 * the only request. A redirect from `requireSession` is rethrown so Next can
 * navigate; any other rejection is recorded as a failure and not retried.
 */
export function IslandClient({
  projectId,
  workspaceId,
  wsUrl,
  can,
  mint,
  autolayout,
}: {
  readonly projectId: string;
  readonly workspaceId: string;
  readonly wsUrl: string;
  readonly can: IslandCan;
  readonly mint: (projectId: string) => Promise<TicketResult>;
  readonly autolayout: Autolayout;
}) {
  return (
    <RealtimeProvider projectId={projectId} wsUrl={wsUrl} mint={mint}>
      <IslandPanel
        projectId={projectId}
        workspaceId={workspaceId}
        can={can}
        autolayout={autolayout}
      />
    </RealtimeProvider>
  );
}

function IslandPanel({
  projectId,
  workspaceId,
  can,
  autolayout,
}: {
  readonly projectId: string;
  readonly workspaceId: string;
  readonly can: IslandCan;
  readonly autolayout: Autolayout;
}) {
  const live = useRealtime();
  const obs: IslandObservation<WorldView> = {
    world: live.state.world,
    cursor: live.cursor,
    canArrange: can.arrange,
  };
  const latest = useRef(obs);
  latest.current = obs;

  const [hold, setHold] = useState<IslandLive<WorldView>>(() => initialIslandLive<WorldView>());
  const view = projectIsland(hold, obs);
  const started = useRef(false);

  useEffect(() => {
    if (view.state !== hold) setHold(view.state);
    if (!view.start || started.current) return;
    started.current = true;
    const pending = view.state;
    void autolayout(projectId).then(
      (result) => {
        const answer: AutolayoutAnswer<WorldView> = result.ok
          ? { ok: true, world: result.world }
          : { ok: false, message: result.message };
        setHold((current) => applyAutolayout(current, pending, latest.current, answer));
      },
      (error: unknown) => {
        unstable_rethrow(error);
        setHold((current) =>
          applyAutolayout(current, pending, latest.current, autolayoutThrown(error)),
        );
      },
    );
  }, [autolayout, hold, projectId, view.start, view.state]);

  const shown = view.shown;
  const agentsHref = `/w/${workspaceId}/p/${projectId}/agents`;

  return (
    <section className="stack">
      <div>
        <h1 className="title">Island</h1>
        <p className="muted">
          Live placements for this project. Buildings are not drawn yet; the counts are the
          world the stream is carrying, or the layout this page just asked for when that world
          had none.
        </p>
        <p>
          <Link className="button button--quiet" href={agentsHref}>
            Agents
          </Link>
        </p>
      </div>

      <div className="card">
        <h2 className="card__title">World</h2>
        <dl className="kv">
          <dt>Connection</dt>
          <dd>
            {live.failure === null || live.failure === ""
              ? live.status
              : `${live.status}: ${live.failure}`}
          </dd>
          <dt>Placements</dt>
          <dd>{shown.placements.length}</dd>
          <dt>Nodes</dt>
          <dd>{nodeCounts(shown.placements)}</dd>
          <dt>Layout</dt>
          <dd>
            {shown.layout === null
              ? "Not laid out"
              : `${shown.layout.theme} (${shown.layout.grid_width}×${shown.layout.grid_height})`}
          </dd>
          <dt>Access</dt>
          <dd>{islandAccess(can)}</dd>
        </dl>
        {view.state.pending && (
          <p className="muted" role="status">
            Laying the island out…
          </p>
        )}
        {view.state.failure !== null && (
          <p className="form__error" role="alert">
            {view.state.failure}
          </p>
        )}
      </div>
    </section>
  );
}

function nodeCounts(placements: readonly { readonly node_kind: string }[]): string {
  if (placements.length === 0) return "None";
  const counts = new Map<string, number>();
  for (const placement of placements) {
    counts.set(placement.node_kind, (counts.get(placement.node_kind) ?? 0) + 1);
  }
  return [...counts.entries()].map(([kind, count]) => `${kind} ${count}`).join(", ");
}
