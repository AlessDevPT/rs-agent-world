"""Which agent lands on which tile, decided without a database.

`assign_tiles` is the whole of the auto-layout's judgement: given a grid, what
already stands on it and the agents a project has, the answer is a value. The
transaction, the row lock and the insert belong to `WorldService.autolayout`;
`tests/integration/test_world_api.py` asserts what they produce, and its race
case records what it does and does not demonstrate about the lock. What is
asserted here is the decision, which is where the defects that matter live - a
tile chosen twice, an agent placed twice, a person's placement moved.

The function is public for exactly this reason. A pure core with the I/O
around it is the only shape in which "the same agents always land on the same
tiles" is a testable sentence rather than a hope.
"""

from __future__ import annotations

import uuid

from agentworld.domain.entities import Agent, WorldLayout, WorldPlacement
from agentworld.domain.enums import AgentInteractionMode, WorldNodeKind
from agentworld.services.world import DEFAULT_BUILDING_KIND, assign_tiles

PROJECT = uuid.UUID("11111111-1111-1111-1111-111111111111")
WORKSPACE = uuid.UUID("22222222-2222-2222-2222-222222222222")


def _layout(width: int = 4, height: int = 3) -> WorldLayout:
    return WorldLayout(
        project_id=PROJECT,
        workspace_id=WORKSPACE,
        theme="island-temperate",
        grid_width=width,
        grid_height=height,
    )


def _agent(agent_id: uuid.UUID, *, kind: str | None = None) -> Agent:
    return Agent(
        id=agent_id,
        workspace_id=WORKSPACE,
        project_id=PROJECT,
        agent_key=f"agent-{agent_id}",
        interaction_mode=AgentInteractionMode.MANAGED,
        display_name="An agent",
        kind=kind,
    )


def _ids(count: int) -> list[uuid.UUID]:
    """Ids that sort in a known order, since the assignment is id-ordered."""
    return [uuid.UUID(f"{n:08x}-0000-0000-0000-000000000000") for n in range(1, count + 1)]


def _node(
    node_id: uuid.UUID,
    tile_q: int,
    tile_r: int,
    *,
    kind: WorldNodeKind = WorldNodeKind.AGENT,
    auto_assigned: bool = True,
) -> WorldPlacement:
    return WorldPlacement(
        project_id=PROJECT,
        workspace_id=WORKSPACE,
        node_kind=kind,
        node_id=node_id,
        tile_q=tile_q,
        tile_r=tile_r,
        building_kind="workshop",
        auto_assigned=auto_assigned,
    )


# ------------------------------------------------------------ a bare island ---


def test_an_empty_island_fills_row_by_row_from_the_origin() -> None:
    """The exact coordinates, not just "distinct ones".

    A test that only asserted uniqueness would pass against an arrangement
    that moved every time the dict iteration order did, and the point of
    ordering by agent id is that the island is reproducible.
    """
    ids = _ids(5)

    new = assign_tiles(layout=_layout(), placed=[], agents=[_agent(i) for i in ids])

    assert [(p.node_id, p.tile_q, p.tile_r) for p in new] == [
        (ids[0], 0, 0),
        (ids[1], 1, 0),
        (ids[2], 2, 0),
        (ids[3], 3, 0),
        (ids[4], 0, 1),
    ]


def test_a_project_with_no_agents_gets_no_placements() -> None:
    assert assign_tiles(layout=_layout(), placed=[], agents=[]) == []


def test_the_order_does_not_depend_on_the_order_the_agents_arrive_in() -> None:
    """Determinism, asserted as the property rather than as a coincidence.

    `list_all` orders by `registered_at`, which two agents created in one
    transaction share - so the listing's order is not total and this function
    deliberately does not use it.
    """
    ids = _ids(4)
    forwards = [_agent(i) for i in ids]
    backwards = list(reversed(forwards))

    assert assign_tiles(layout=_layout(), placed=[], agents=forwards) == assign_tiles(
        layout=_layout(), placed=[], agents=backwards
    )


# ------------------------------------------------- an island with things on ---


def test_an_occupied_tile_is_skipped() -> None:
    ids = _ids(2)
    taken = _node(uuid.uuid4(), 1, 0, kind=WorldNodeKind.WORKFLOW)

    new = assign_tiles(layout=_layout(), placed=[taken], agents=[_agent(i) for i in ids])

    assert [(p.tile_q, p.tile_r) for p in new] == [(0, 0), (2, 0)]


def test_a_persons_placement_is_never_moved_or_duplicated() -> None:
    """The one thing the auto-layout must not do.

    `auto_assigned = false` means a human dragged it. The protection is not a
    check on that column, which is the point worth stating: an agent that has
    a node is simply not in the unplaced list, so neither flavour of
    placement can be moved and the column is advice to the island rather than
    a rule here.
    """
    ids = _ids(2)
    mine = _node(ids[1], 3, 2, auto_assigned=False)

    new = assign_tiles(layout=_layout(), placed=[mine], agents=[_agent(i) for i in ids])

    assert [(p.node_id, p.tile_q, p.tile_r) for p in new] == [(ids[0], 0, 0)]


def test_an_agent_that_already_has_a_node_is_not_placed_again() -> None:
    """Repeated layouts are the normal case, not an error path."""
    ids = _ids(3)
    agents = [_agent(i) for i in ids]
    first = assign_tiles(layout=_layout(), placed=[], agents=agents)

    again = assign_tiles(layout=_layout(), placed=first, agents=agents)

    assert again == []


def test_a_node_of_another_kind_sharing_the_id_does_not_count_as_placed() -> None:
    """`node_id` is polymorphic and has no foreign key.

    Six kinds share the column, so a workflow and an agent can hold the same
    uuid without either being the other. Matching on the id alone would leave
    an agent off its own island; the identity is the pair.
    """
    shared = _ids(1)[0]
    workflow_node = _node(shared, 0, 0, kind=WorldNodeKind.WORKFLOW)

    new = assign_tiles(layout=_layout(), placed=[workflow_node], agents=[_agent(shared)])

    assert [(p.node_kind, p.node_id, p.tile_q, p.tile_r) for p in new] == [
        (WorldNodeKind.AGENT, shared, 1, 0)
    ]


def test_a_full_grid_places_what_fits_and_leaves_the_rest() -> None:
    """The far edge, and it must not raise.

    A 24 by 24 default is 576 tiles, so this is reachable only with a shrunk
    grid or a very large project. Placing the island that fits beats refusing
    the whole request, and laying out again after the grid grows places the
    remainder - which is why the call is idempotent.
    """
    ids = _ids(5)

    new = assign_tiles(layout=_layout(2, 1), placed=[], agents=[_agent(i) for i in ids])

    assert [(p.node_id, p.tile_q, p.tile_r) for p in new] == [(ids[0], 0, 0), (ids[1], 1, 0)]


# --------------------------------------------------------- what it looks like ---


def test_the_building_is_the_agents_own_kind() -> None:
    (placement,) = assign_tiles(
        layout=_layout(), placed=[], agents=[_agent(_ids(1)[0], kind="library")]
    )

    assert placement.building_kind == "library"


def test_an_agent_with_no_kind_gets_the_default_building() -> None:
    """`agents.kind` is nullable free text, so the fallback is load-bearing.

    `building_kind` is `NOT NULL`, so a null `kind` has to become something;
    asserted against the constant rather than the string so the two cannot
    drift.
    """
    (placement,) = assign_tiles(layout=_layout(), placed=[], agents=[_agent(_ids(1)[0])])

    assert placement.building_kind == DEFAULT_BUILDING_KIND


def test_what_the_layout_claims_and_what_it_leaves_alone() -> None:
    """`auto_assigned` is true - it placed this - and nothing else is invented.

    No character sprite, no accent, no icon, no district, and the footprint,
    rotation, z-order and scale are the entity's own defaults, which are the
    column defaults. The art vocabulary is Phase 9's and the backend is not
    told it.
    """
    (placement,) = assign_tiles(layout=_layout(), placed=[], agents=[_agent(_ids(1)[0])])

    assert placement.auto_assigned is True
    assert placement.character_kind is None
    assert placement.accent_color is None
    assert placement.icon is None
    assert placement.district_id is None
    assert (placement.width, placement.height, placement.rotation) == (1, 1, 0)
    assert (placement.z_order, placement.scale, placement.hidden) == (0, 1.0, False)
    assert (placement.workspace_id, placement.project_id) == (WORKSPACE, PROJECT)
