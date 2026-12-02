"""Reading a project's island, and laying one out.

Two methods. Step 7 of Phase 3 added the read; `POST …/world/autolayout` is
the one write route of the six `03-API-AND-FRONTEND.md` §5 lists that needs no
gesture behind it - there is nothing for a user to drag - which is why it can
land before the island does. It still needs a *caller*: nothing invokes it
automatically, so until the island asks, the read goes on answering `null` and
`[]`. The others - a moved building, a shaped grid, a drawn route, districts -
stay with the island's own milestone.

**The auto-layout is the only path that writes a placement**, and nothing
about an agent's own lifecycle calls it. Creating, registering, archiving or
restoring an agent writes no `world_*` row, which keeps the one `INSERT` into
`agents` unable to fail because a tile was taken.

**It does falsify half of `08-PHASE-3-READINESS.md` §2.10**, and the half is
worth naming rather than paraphrasing away: the criterion reads "no reducer,
service or ingest path writes a `world_*` table", and this module is the
service. The reducer and ingest halves still hold - no reducer, dispatch or
`advance()` path calls `UnitOfWork.world()` at all - and §2.10 now records
this path by name instead of claiming that nothing under `apps/api/src/`
writes one.

**A node outlives its agent's archiving.** Nothing removes a node, so an
agent that has one keeps it through being archived and restored, which is
what `01-DOMAIN-AND-PROTOCOL.md` §10 requires and what
`test_world_separation.py` pins. What needs a later call is an agent that
never had a node - registered after the last auto-layout, or archived before
the first - and that call is safe at any time.

Nothing here is in the execution path. `advance()`, the dispatch worker and
the reaper neither import this module nor need to: an island reflects state
and never holds it, which `test_world_separation.py` asserts of the tables and
this service keeps true of the code above them.
"""

from __future__ import annotations

from collections.abc import Iterator, Sequence
from uuid import UUID

from agentworld.domain.entities import Agent, World, WorldLayout, WorldPlacement
from agentworld.domain.enums import WorldNodeKind
from agentworld.domain.errors import NotFoundError
from agentworld.domain.policy import Action, Resource, authorize
from agentworld.domain.principals import UserPrincipal
from agentworld.repositories.base import TenantScope
from agentworld.repositories.unit_of_work import UnitOfWork, UnitOfWorkFactory

#: What an agent whose `kind` is unset becomes on the island.
#:
#: `agents.kind` is free-form `text` and nullable, so there is no vocabulary
#: to map and nothing here invents one: `building_kind` is the agent's own
#: `kind` whenever it has one. This is the fallback for the rest, and the
#: sprite vocabulary itself belongs to the art, which is Phase 9 - which is
#: also why `building_kind` is `text` in the schema rather than an enum.
DEFAULT_BUILDING_KIND = "workshop"


class WorldService:
    """The island's read side, and the one write that seeds it."""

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

    async def autolayout(self, principal: UserPrincipal, project_id: UUID) -> World:
        """Give every unplaced agent a tile, and return the island.

        `Action.WORLD_UPDATE` is a member's, so a viewer gets 403 - the same
        split `01-DOMAIN-AND-PROTOCOL.md` §10 states for moving a node, and
        for the same reason: a viewer watching an execution may not rearrange
        the island under the person building it. The project lookup runs
        first and under the caller's memberships, so a stranger gets 404
        rather than 403 and cannot tell an island they may not see from one
        that does not exist.

        **Idempotent, and safe to call concurrently.** Everything below runs
        inside one transaction, after `ensure_layout` has locked this
        project's layout row:

        1. the lock makes the read-then-write of tile choice a critical
           section, so two simultaneous callers cannot choose one tile;
        2. the placements read *after* the lock is what decides who is
           unplaced, so the second caller sees the first's work and places
           nothing;
        3. `place` conflicts on `(project_id, node_kind, node_id)`, which
           makes the write itself idempotent even if a caller arrives with a
           stale list;
        4. the single transaction means a failure anywhere leaves neither a
           layout row nor a placement - there is no partial island.

        A person's manual placement is never touched: an agent that already
        has a node is simply not in the unplaced list, whatever
        `auto_assigned` says about who put it there.
        """
        async with self._factory.begin(visible_workspaces=set(principal.memberships)) as work:
            workspace_id = await _workspace_of(work, project_id)
            authorize(principal, Action.WORLD_UPDATE, Resource(workspace_id))
            scope = TenantScope(workspace_id, project_id)
            island = work.world(scope)

            layout = await island.ensure_layout()
            placed = await island.placements()
            agents = await work.agents(scope).list_all()

            new = assign_tiles(layout=layout, placed=placed, agents=agents)
            if new:
                await island.place(new)
                placed = await island.placements()
            return World(layout=layout, placements=placed)


def assign_tiles(
    *,
    layout: WorldLayout,
    placed: Sequence[WorldPlacement],
    agents: Sequence[Agent],
) -> list[WorldPlacement]:
    """Which agents go on which free tiles. Pure, and therefore testable.

    Public because it is the part worth asserting without a database: given a
    grid, what is already on it and a list of agents, the answer is a value.
    The transaction, the lock and the insert are the service's; the decision
    is here.

    **Deterministic, and ordered by agent id.** Not by `registered_at`, which
    is the order the agents listing returns and would have been the prettier
    island: two agents created in one transaction share `now()`, so that
    order is not total, and a layout that depends on which of a tie came back
    first is a layout no test can pin. The arrangement itself is plain -
    row-major across the grid - because a pleasing one is a design decision
    and the art is Phase 9.

    **Only agents the listing returns are placed**, so an archived agent gets
    no tile. The other direction is the separation's own guarantee and is
    already pinned by `test_world_separation.py`: an agent archived *after*
    being placed keeps its node and renders shuttered.

    **A full grid places what fits and refuses nothing.** 24 by 24 is 576
    tiles against a project's agents, so this is the far edge; when it is
    reached the remaining agents stay unplaced, the call still succeeds, and
    laying out again after the grid grows places them. Failing the whole
    request would leave the island that did fit unbuilt for no gain.
    """
    occupied = {(p.tile_q, p.tile_r) for p in placed}
    already = {p.node_id for p in placed if p.node_kind is WorldNodeKind.AGENT}
    unplaced = sorted((a for a in agents if a.id not in already), key=lambda a: a.id)
    return [
        WorldPlacement(
            project_id=layout.project_id,
            workspace_id=layout.workspace_id,
            node_kind=WorldNodeKind.AGENT,
            node_id=agent.id,
            tile_q=tile_q,
            tile_r=tile_r,
            building_kind=agent.kind or DEFAULT_BUILDING_KIND,
            #: Left unset deliberately. A character sprite is a second
            #: vocabulary the backend is not told, and `03-API-AND-FRONTEND.md`
            #: §5 gives the island one character per `character_kind` - a
            #: choice for whoever owns the sprites, not a default to invent.
            character_kind=None,
            auto_assigned=True,
        )
        # `strict=False` is the point rather than an oversight: the tile
        # generator is open-ended by design, and a grid with fewer free tiles
        # than agents must run out quietly rather than raise.
        for agent, (tile_q, tile_r) in zip(unplaced, _free_tiles(layout, occupied), strict=False)
    ]


def _free_tiles(layout: WorldLayout, occupied: set[tuple[int, int]]) -> Iterator[tuple[int, int]]:
    """Every unoccupied tile, row by row.

    A generator rather than a list: `zip` stops at the shorter side, so a grid
    of 576 tiles is never materialised to place three agents, and a grid with
    fewer free tiles than agents simply runs out.
    """
    for tile_r in range(layout.grid_height):
        for tile_q in range(layout.grid_width):
            if (tile_q, tile_r) not in occupied:
                yield tile_q, tile_r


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
