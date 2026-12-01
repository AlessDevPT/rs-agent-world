"""Reading a project's island.

One method, and deliberately only one. Step 7 of Phase 3 is the read API;
`03-API-AND-FRONTEND.md` lists five write routes beside it - the layout, a
node, a route, districts and the auto-layout - and those belong to the
island's own milestone, where there is a client to issue them.

Nothing here is in the execution path. `advance()`, the dispatch worker and
the reaper neither import this module nor need to: an island reflects state
and never holds it, which `test_world_separation.py` asserts of the tables and
this service's single read keeps true of the code above them.
"""

from __future__ import annotations

from uuid import UUID

from agentworld.domain.entities import World
from agentworld.domain.errors import NotFoundError
from agentworld.domain.policy import Action, Resource, authorize
from agentworld.domain.principals import UserPrincipal
from agentworld.repositories.base import TenantScope
from agentworld.repositories.unit_of_work import UnitOfWork, UnitOfWorkFactory


class WorldService:
    """The island's read side."""

    def __init__(self, factory: UnitOfWorkFactory) -> None:
        self._factory = factory

    async def read(self, principal: UserPrincipal, project_id: UUID) -> World:
        """The layout and the placements, from one transaction.

        `Action.WORLD_READ` is a viewer's, which the role matrix has said
        since Phase 1 and `test_policy.py` already asserted - the permission
        existed before anything served it. A viewer may look at the island
        because looking is all this does; moving a building is
        `Action.WORLD_UPDATE` and a member's.

        Both reads share the transaction so the pair is consistent. They are
        also both cheap and bounded by one project's grid, so there is no
        pagination here and no limit to tune: `grid_is_a_usable_size` caps a
        grid at 256 by 256, and `world_nodes_tile_key` allows one anchored
        node per tile.
        """
        async with self._factory.begin(visible_workspaces=set(principal.memberships)) as work:
            workspace_id = await _workspace_of(work, project_id)
            authorize(principal, Action.WORLD_READ, Resource(workspace_id))
            repository = work.world(TenantScope(workspace_id, project_id))
            return World(
                layout=await repository.layout(),
                placements=await repository.placements(),
            )


async def _workspace_of(work: UnitOfWork, project_id: UUID) -> UUID:
    """Which of the caller's workspaces holds this project.

    Works only because the session was opened over the caller's memberships:
    row-level security then confines the lookup to projects they can already
    see, so a stranger's project id has no row and 404s - before the
    authorize call, which is why a stranger cannot tell a project they may not
    see from one that does not exist.

    A local copy, as in `services/agent_test.py`. The helper is private to
    each service module rather than imported across them.
    """
    workspace_id = await work.project_lookup.workspace_of(project_id)
    if workspace_id is None:
        raise NotFoundError("Project not found", project_id=str(project_id))
    return workspace_id
