import { notFound } from "next/navigation";

import { autolayoutAction, mintStreamTicketAction } from "@/app/actions";
import { getProject } from "@/lib/api/agents";
import { ApiError } from "@/lib/api/client";
import type { Project } from "@/lib/api/tenancy";
import { publicEnv } from "@/lib/env";
import { islandCan } from "@/lib/island/capabilities";
import { requireSession } from "@/lib/session";

import { IslandClient } from "./island-client";

export const dynamic = "force-dynamic";

export const metadata = { title: "Island · AgentWorld" };

/**
 * One project's island.
 *
 * **This page authorizes itself rather than trusting the layout above.** A
 * layout and its page run concurrently: the layout's `notFound()` decides
 * what is sent to the browser, not what runs here. Membership is checked
 * again, then the project, then the project's workspace against the path.
 *
 * **The token stops here.** `can` is a plain object and the two mutations
 * are server actions. The client receives those and the websocket origin,
 * and never the access token. `can` decides what to offer; the API decides
 * what to do. A viewer may open the island and must not be the one to lay
 * it out.
 *
 * **The provider is mounted here, not in the project layout.** One socket
 * per project per tab, and only the page that reads the stream should open
 * it. The agents list does not.
 */
export default async function IslandPage({
  params,
}: {
  readonly params: Promise<{ workspaceId: string; projectId: string }>;
}) {
  const { workspaceId, projectId } = await params;
  const { token, me } = await requireSession(`/w/${workspaceId}/p/${projectId}/island`);

  const membership = me.workspaces.find((entry) => entry.workspace.id === workspaceId);
  if (membership === undefined) notFound();

  let project: Project;
  try {
    project = await getProject(token, projectId);
  } catch (caught) {
    if (caught instanceof ApiError && caught.problem.status === 404) notFound();
    throw caught;
  }
  if (project.workspace_id !== workspaceId) notFound();

  const can = islandCan(membership.role);

  return (
    <IslandClient
      projectId={projectId}
      workspaceId={workspaceId}
      wsUrl={publicEnv.wsUrl}
      can={can}
      mint={mintStreamTicketAction}
      autolayout={autolayoutAction}
    />
  );
}
