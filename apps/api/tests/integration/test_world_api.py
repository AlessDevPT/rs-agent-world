"""`GET /v1/projects/{id}/world`, and the auto-layout that fills it.

The read is step 7 of Phase 3. Its criterion is that placements and the layout
are readable at `viewer` and that `test_world_separation.py` still passes. The
role itself is asserted generically by `test_role_matrix.py`, which carries a
row for each of these routes; what is asserted here is the half a role matrix
cannot see - that the body is this project's island, in draw order, with no
execution state in it.

**The read's placements are still inserted as SQL**, now that a writer
exists, and that is deliberate. A read test whose fixture came from
`POST …/world/autolayout` would assert the writer's arrangement rather than
the reader's output, and would pass against a reader that simply echoed what
the writer had produced; one that skipped the insert would assert an empty
list and pass against a handler that returns nothing. The auto-layout's own
tests, in the second half of this file, go through the route.
"""

from __future__ import annotations

import asyncio
import uuid
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text
from test_executions_api import Scenario
from test_world_separation import FORBIDDEN_COLUMNS

from agentworld.api.v1.world import LayoutView, PlacementView
from agentworld.domain.enums import MemberRole
from agentworld.domain.principals import UserPrincipal
from agentworld.infra.db import Database
from agentworld.repositories.unit_of_work import UnitOfWorkFactory
from agentworld.repositories.world import WorldRepository
from agentworld.services.world import WorldService
from helpers import Actor, FakeAuthProvider, seed_membership, seed_user

pytestmark = pytest.mark.integration


async def _place(
    db: Database,
    *,
    workspace_id: str,
    project_id: str,
    node_id: uuid.UUID,
    q: int,
    r: int,
    kind: str = "agent",
    building: str = "workshop",
    **columns: object,
) -> None:
    extra_names = "".join(f", {name}" for name in columns)
    extra_binds = "".join(f", :{name}" for name in columns)
    async with db.session() as session:
        await session.execute(
            text(
                "INSERT INTO world_nodes (workspace_id, project_id, node_kind, node_id, "
                f" tile_q, tile_r, building_kind{extra_names}) "
                "VALUES (:w, :p, :kind, :node, :q, :r, :building"
                f"{extra_binds})"
            ),
            {
                "w": workspace_id,
                "p": project_id,
                "kind": kind,
                "node": node_id,
                "q": q,
                "r": r,
                "building": building,
                **columns,
            },
        )


def _read(client: TestClient, actor: Actor, project_id: str) -> Any:
    response = client.get(f"/v1/projects/{project_id}/world", headers=actor.headers)
    assert response.status_code == 200, response.text
    return response.json()


def _lay_out(client: TestClient, actor: Actor, project_id: str) -> Any:
    response = client.post(f"/v1/projects/{project_id}/world/autolayout", headers=actor.headers)
    assert response.status_code == 200, response.text
    return response.json()


def _add_agent(scenario: Scenario, actor: Actor, key: str, **fields: Any) -> str:
    created = scenario.client.post(
        f"/v1/projects/{scenario.project_id}/agents",
        json={
            "display_name": key.title(),
            "agent_key": key,
            "interaction_mode": "managed",
            **fields,
        },
        headers=actor.headers,
    )
    assert created.status_code == 201, created.text
    return str(created.json()["id"])


def _service(factory: UnitOfWorkFactory) -> WorldService:
    return WorldService(factory)


def _principal(
    scenario: Scenario, actor: Actor, role: MemberRole = MemberRole.OWNER
) -> UserPrincipal:
    return UserPrincipal(
        user_id=actor.user_id,
        email=actor.email,
        memberships={uuid.UUID(scenario.workspace_id): role},
    )


#: Counted by hand rather than through the repositories, so a test about what
#: a write did cannot be fooled by the code that did it. `audit_log` is keyed
#: on the workspace and not the project, which is why it takes a different
#: parameter.
_COUNTS = {
    "world_nodes": "SELECT count(*) FROM world_nodes WHERE project_id = :id",
    "world_layouts": "SELECT count(*) FROM world_layouts WHERE project_id = :id",
    "events": "SELECT count(*) FROM events WHERE project_id = :id",
    "audit_log": "SELECT count(*) FROM audit_log WHERE workspace_id = :id",
}


async def _count(db: Database, table: str, row_id: str) -> int:
    async with db.session() as session:
        result = await session.execute(text(_COUNTS[table]), {"id": row_id})
        return int(result.scalar_one())


# ------------------------------------------------------------ an empty island ---


async def test_a_project_nobody_has_laid_out_reads_as_null_and_empty(
    client: TestClient, actor: Actor
) -> None:
    """Both keys are present. `layout` is null rather than a default.

    This is every project until somebody lays one out, and nothing lays one
    out automatically - so it is the shape the island meets first, and the one
    the `world` snapshot key carries.
    """
    scenario = Scenario(client, actor)

    body = _read(client, actor, scenario.project_id)

    assert body == {"layout": None, "placements": []}


# ------------------------------------------------------------- a real island ---


async def test_a_placement_carries_everything_a_renderer_needs(
    client: TestClient, actor: Actor, owner_database: Database
) -> None:
    scenario = Scenario(client, actor)
    node_id = uuid.uuid4()
    await _place(
        owner_database,
        workspace_id=scenario.workspace_id,
        project_id=scenario.project_id,
        node_id=node_id,
        q=3,
        r=4,
        building="library",
        width=2,
        height=2,
        rotation=90,
        z_order=5,
        character_kind="scholar",
        accent_color="#2244ff",
        icon="book",
        hidden=True,
        auto_assigned=False,
    )

    placements = _read(client, actor, scenario.project_id)["placements"]

    assert placements == [
        {
            "node_kind": "agent",
            "node_id": str(node_id),
            "district_id": None,
            "tile_q": 3,
            "tile_r": 4,
            "width": 2,
            "height": 2,
            "rotation": 90,
            "z_order": 5,
            "building_kind": "library",
            "character_kind": "scholar",
            "accent_color": "#2244ff",
            "icon": "book",
            "scale": 1.0,
            "auto_assigned": False,
            "hidden": True,
        }
    ]


async def test_scale_is_a_number_and_not_a_decimal_string(
    client: TestClient, actor: Actor, owner_database: Database
) -> None:
    """`Numeric(3, 2)` would reach a renderer as `"1.50"` if it were not cast.

    A string here is the kind of defect that survives every type checker and
    fails in a browser, so it is asserted on the parsed JSON rather than on
    the view object.
    """
    scenario = Scenario(client, actor)
    await _place(
        owner_database,
        workspace_id=scenario.workspace_id,
        project_id=scenario.project_id,
        node_id=uuid.uuid4(),
        q=1,
        r=1,
        scale="1.50",
    )

    scale = _read(client, actor, scenario.project_id)["placements"][0]["scale"]

    assert isinstance(scale, float) and scale == 1.5


async def test_the_layout_is_returned_when_a_row_exists(
    client: TestClient, actor: Actor, owner_database: Database
) -> None:
    scenario = Scenario(client, actor)
    async with owner_database.session() as session:
        await session.execute(
            text(
                "INSERT INTO world_layouts (workspace_id, project_id, theme, "
                " grid_width, grid_height, camera) "
                "VALUES (:w, :p, 'island-arctic', 32, 48, CAST(:camera AS jsonb))"
            ),
            {
                "w": scenario.workspace_id,
                "p": scenario.project_id,
                "camera": '{"q": 2, "r": 3, "zoom": 1.5}',
            },
        )

    layout = _read(client, actor, scenario.project_id)["layout"]

    assert layout == {
        "theme": "island-arctic",
        "grid_width": 32,
        "grid_height": 48,
        "tiles": [],
        "landmarks": [],
        "camera": {"q": 2, "r": 3, "zoom": 1.5},
    }


async def test_placements_come_back_in_draw_order(
    client: TestClient, actor: Actor, owner_database: Database
) -> None:
    """`z_order`, then the tile. Two nodes on one layer have a fixed order.

    Without the explicit ordering this passes or fails on whichever index
    Postgres chose, which is the sort of test that goes green for a year and
    then flakes on a version upgrade.
    """
    scenario = Scenario(client, actor)
    common = {
        "workspace_id": scenario.workspace_id,
        "project_id": scenario.project_id,
    }
    await _place(owner_database, node_id=uuid.uuid4(), q=9, r=9, z_order=3, **common)
    await _place(owner_database, node_id=uuid.uuid4(), q=5, r=1, z_order=1, **common)
    await _place(owner_database, node_id=uuid.uuid4(), q=2, r=7, z_order=1, **common)

    placements = _read(client, actor, scenario.project_id)["placements"]

    assert [(p["z_order"], p["tile_q"], p["tile_r"]) for p in placements] == [
        (1, 2, 7),
        (1, 5, 1),
        (3, 9, 9),
    ]


# -------------------------------------------------------------- the boundary ---


async def test_the_island_is_this_projects_and_not_a_siblings(
    client: TestClient, actor: Actor, owner_database: Database
) -> None:
    """Row-level security isolates a workspace, not a project.

    Two projects in one workspace, a node in each. If the query leant on RLS
    alone both would come back, which is the bug this test exists for -
    `test_world_separation.py`'s own RLS case shows the same thing from the
    other side, seeing both projects' districts with one workspace visible.
    """
    scenario = Scenario(client, actor)
    sibling = client.post(
        f"/v1/workspaces/{scenario.workspace_id}/projects",
        json={"name": "Mainland"},
        headers=actor.headers,
    ).json()
    mine, theirs = uuid.uuid4(), uuid.uuid4()
    await _place(
        owner_database,
        workspace_id=scenario.workspace_id,
        project_id=scenario.project_id,
        node_id=mine,
        q=1,
        r=1,
    )
    await _place(
        owner_database,
        workspace_id=scenario.workspace_id,
        project_id=str(sibling["id"]),
        node_id=theirs,
        q=1,
        r=1,
    )

    body = _read(client, actor, scenario.project_id)
    sibling_body = _read(client, actor, str(sibling["id"]))

    assert [p["node_id"] for p in body["placements"]] == [str(mine)]
    assert [p["node_id"] for p in sibling_body["placements"]] == [str(theirs)]


async def test_an_outsider_cannot_read_an_island(
    client: TestClient, actor: Actor, make_actor: Any
) -> None:
    """A project the caller cannot see is a 404, not a 403.

    The lookup runs under the caller's memberships, so a stranger's project
    id has no row - which is why they cannot tell an island they may not see
    from one that does not exist.
    """
    scenario = Scenario(client, actor)
    outsider = make_actor("outsider@example.com")

    response = client.get(f"/v1/projects/{scenario.project_id}/world", headers=outsider.headers)

    assert response.status_code == 404, response.text


# --------------------------------------------------------- the separation ---


async def test_a_placement_outlives_the_agent_it_places(
    client: TestClient, actor: Actor, owner_database: Database
) -> None:
    """The orphan is returned, not filtered out.

    `test_world_separation.py` pins the row surviving a deleted agent; this
    pins the endpoint not quietly hiding it. An island that emptied itself
    because a referent was deleted is the failure the presentation tables
    exist to avoid, and a reader that dropped the row would reintroduce it
    above them.
    """
    scenario = Scenario(client, actor)
    agent_id = uuid.UUID(scenario.agent["id"])
    await _place(
        owner_database,
        workspace_id=scenario.workspace_id,
        project_id=scenario.project_id,
        node_id=agent_id,
        q=6,
        r=6,
    )

    async with owner_database.session() as session:
        await session.execute(text("DELETE FROM agents WHERE id = :i"), {"i": agent_id})

    placements = _read(client, actor, scenario.project_id)["placements"]

    assert [p["node_id"] for p in placements] == [str(agent_id)]


def test_the_views_name_no_forbidden_column() -> None:
    """The forbidden-name rule, applied to the API and not only the tables.

    The list is imported from `test_world_separation.py` rather than copied,
    so there is one list: a name added there binds this test on the same
    commit. A `status` field here would be a cache of execution state with a
    different spelling, and the schema check would not see it.
    """
    fields = set(PlacementView.model_fields) | set(LayoutView.model_fields)

    assert fields & set(FORBIDDEN_COLUMNS) == set()
    # And the control: `hidden` is a user's choice, deliberately not on the
    # list, so the assertion above is not passing because the list is empty.
    assert "hidden" in fields and "hidden" not in FORBIDDEN_COLUMNS


# ======================================================== the auto-layout ===
#
# `POST /v1/projects/{id}/world/autolayout`, the one write route of the six
# `03-API-AND-FRONTEND.md` §5 lists with no gesture behind it - nothing for a
# user to drag - which is why it can land before the island does. It still
# needs a caller, and has none yet. The tile arithmetic is asserted without a
# database in `tests/unit/test_world_autolayout.py`; what is asserted here is
# everything that only a database can answer - two callers at once, the
# transaction, RLS, and the body the route returns.


async def test_laying_out_an_island_places_every_agent_the_project_has(
    client: TestClient, actor: Actor
) -> None:
    scenario = Scenario(client, actor)
    _add_agent(scenario, actor, "archivist", kind="library")
    _add_agent(scenario, actor, "courier")

    body = _lay_out(client, actor, scenario.project_id)

    assert body["layout"] == {
        "theme": "island-temperate",
        "grid_width": 24,
        "grid_height": 24,
        "tiles": [],
        "landmarks": [],
        "camera": {},
    }
    assert len(body["placements"]) == 3
    assert {(p["tile_q"], p["tile_r"]) for p in body["placements"]} == {(0, 0), (1, 0), (2, 0)}
    assert all(p["auto_assigned"] for p in body["placements"])
    assert all(p["node_kind"] == "agent" for p in body["placements"])
    assert sorted(p["building_kind"] for p in body["placements"]) == [
        "library",
        "workshop",
        "workshop",
    ]


async def test_a_project_with_no_agents_gets_its_ground_and_nothing_standing_on_it(
    client: TestClient, actor: Actor, owner_database: Database
) -> None:
    """The layout row is written even with nothing to place.

    Deliberate: `03-API-AND-FRONTEND.md` §5 says the auto-layout exists so
    the island is never empty, and a grid with no buildings is still an
    island. It is also what makes the call's own lock available to the next
    caller, who may have an agent to place.
    """
    scenario = Scenario(client, actor)
    project = client.post(
        f"/v1/workspaces/{scenario.workspace_id}/projects",
        json={"name": "Uninhabited"},
        headers=actor.headers,
    ).json()

    body = _lay_out(client, actor, str(project["id"]))

    assert body["placements"] == []
    assert body["layout"] is not None
    assert await _count(owner_database, "world_layouts", str(project["id"])) == 1


async def test_the_body_is_exactly_what_the_read_returns_afterwards(
    client: TestClient, actor: Actor
) -> None:
    """One shape, from one view model, so a client can use either.

    The route answers with `WorldView` because what an auto-layout produces
    *is* the island - and `api/ws/frames.py` builds the snapshot's `world` key
    from the same class, which `test_realtime_gateway.py` pins. The three
    cannot drift.
    """
    scenario = Scenario(client, actor)
    _add_agent(scenario, actor, "courier")

    laid_out = _lay_out(client, actor, scenario.project_id)

    assert laid_out == _read(client, actor, scenario.project_id)
    assert laid_out["placements"] != []


# ------------------------------------------------------------- idempotency ---


async def test_laying_out_twice_writes_nothing_the_second_time(
    client: TestClient, actor: Actor, owner_database: Database
) -> None:
    scenario = Scenario(client, actor)
    _add_agent(scenario, actor, "courier")

    first = _lay_out(client, actor, scenario.project_id)
    second = _lay_out(client, actor, scenario.project_id)

    assert first == second
    assert await _count(owner_database, "world_nodes", scenario.project_id) == 2
    assert await _count(owner_database, "world_layouts", scenario.project_id) == 1


async def test_a_person_who_moved_a_building_keeps_it_where_they_put_it(
    client: TestClient, actor: Actor, owner_database: Database
) -> None:
    """The failure this route most needs not to have.

    A placement at `auto_assigned = false` is somebody's arrangement. Laying
    out again must leave it exactly where it is - and must not place a second
    node for the same agent on a free tile, which the primary key would allow
    if the identity were anything other than the `(kind, id)` pair.
    """
    scenario = Scenario(client, actor)
    courier = _add_agent(scenario, actor, "courier")
    await _place(
        owner_database,
        workspace_id=scenario.workspace_id,
        project_id=scenario.project_id,
        node_id=uuid.UUID(courier),
        q=11,
        r=7,
        building="market",
        auto_assigned=False,
    )

    placements = _lay_out(client, actor, scenario.project_id)["placements"]

    mine = [p for p in placements if p["node_id"] == courier]
    assert len(mine) == 1
    assert (mine[0]["tile_q"], mine[0]["tile_r"]) == (11, 7)
    assert mine[0]["building_kind"] == "market" and mine[0]["auto_assigned"] is False
    # And the agent the scenario made is placed, on a tile that is not theirs.
    assert len(placements) == 2
    assert (0, 0) in {(p["tile_q"], p["tile_r"]) for p in placements}


# ------------------------------------------------------------- concurrency ---


async def test_two_simultaneous_layouts_place_each_agent_exactly_once(
    client: TestClient,
    actor: Actor,
    factory: UnitOfWorkFactory,
    owner_database: Database,
) -> None:
    """Two real transactions at once, and the island they agree on.

    What this asserts is the outcome: one layout row, three agents on three
    distinct tiles, and both callers returning the finished island rather
    than one of them failing. Driven through the service rather than the
    route because `TestClient` is synchronous - two gathered calls are two
    sessions and two real transactions.

    **It does not demonstrate that the `FOR UPDATE` is necessary**, and
    reading it that way would be the easy mistake. By inspection - nobody has
    run it with the lock removed - this case passes without it twice over: on
    a project with no layout row the second
    caller's `INSERT … ON CONFLICT DO NOTHING` blocks on the first caller's
    uncommitted row, so the two are serialised before either chooses
    anything; and once the row exists, both callers read the same placements,
    `assign_tiles` is deterministic, so they compute the same assignment and
    the conflict target on `(project_id, node_kind, node_id)` absorbs the
    duplicate write. The lock earns its place against a caller whose list
    differs - an agent registered between the two reads, or
    `PUT …/world/nodes/…` when it arrives - and pinning that needs a test
    that holds the layout row in a side session and asserts this call waits.
    That test is not written yet; `ensure_layout`'s docstring says the same.
    """
    scenario = Scenario(client, actor)
    _add_agent(scenario, actor, "courier")
    _add_agent(scenario, actor, "archivist")
    service = _service(factory)
    who = _principal(scenario, actor)
    project_id = uuid.UUID(scenario.project_id)

    first, second = await asyncio.gather(
        service.autolayout(who, project_id),
        service.autolayout(who, project_id),
    )

    assert await _count(owner_database, "world_nodes", scenario.project_id) == 3
    assert await _count(owner_database, "world_layouts", scenario.project_id) == 1
    # Both callers see the finished island, and no tile is claimed twice.
    for island in (first, second):
        tiles = [(p.tile_q, p.tile_r) for p in island.placements]
        assert len(island.placements) == 3
        assert len(set(tiles)) == 3


# ------------------------------------------------------- the boundary again ---


async def test_laying_out_one_island_leaves_a_siblings_alone(
    client: TestClient, actor: Actor, owner_database: Database
) -> None:
    """Two projects in one workspace, which RLS alone does not separate."""
    scenario = Scenario(client, actor)
    sibling = client.post(
        f"/v1/workspaces/{scenario.workspace_id}/projects",
        json={"name": "Mainland"},
        headers=actor.headers,
    ).json()

    _lay_out(client, actor, scenario.project_id)

    assert await _count(owner_database, "world_nodes", scenario.project_id) == 1
    assert await _count(owner_database, "world_nodes", str(sibling["id"])) == 0
    assert await _count(owner_database, "world_layouts", str(sibling["id"])) == 0
    assert _read(client, actor, str(sibling["id"])) == {"layout": None, "placements": []}


async def test_a_viewer_cannot_lay_out_an_island_and_a_member_can(
    client: TestClient,
    actor: Actor,
    auth: FakeAuthProvider,
    owner_database: Database,
) -> None:
    """403 against 200, on the same project.

    `test_role_matrix.py` carries the row that asserts this generically for
    every role; this is the pair in one place, because `world.update` being a
    member's while `world.read` is a viewer's is the whole permission design
    of the island - a viewer watching an execution may not rearrange it under
    the person building it.
    """
    scenario = Scenario(client, actor)
    viewer = Actor(auth, "viewer@example.com")
    member = Actor(auth, "member@example.com")
    for who, role in ((viewer, MemberRole.VIEWER), (member, MemberRole.MEMBER)):
        await seed_user(owner_database, who.user_id, who.email)
        await seed_membership(owner_database, uuid.UUID(scenario.workspace_id), who.user_id, role)

    refused = client.post(
        f"/v1/projects/{scenario.project_id}/world/autolayout", headers=viewer.headers
    )

    assert refused.status_code == 403, refused.text
    assert await _count(owner_database, "world_layouts", scenario.project_id) == 0
    assert _lay_out(client, member, scenario.project_id)["placements"] != []


async def test_an_outsider_cannot_lay_out_an_island_they_cannot_see(
    client: TestClient, actor: Actor, make_actor: Any, owner_database: Database
) -> None:
    """404 rather than 403, for the reason the read gives: the project lookup
    runs under the caller's memberships and resolves before the authorize
    call, so a stranger cannot tell an island they may not touch from one that
    does not exist."""
    scenario = Scenario(client, actor)
    outsider = make_actor("stranger@example.com")

    response = client.post(
        f"/v1/projects/{scenario.project_id}/world/autolayout", headers=outsider.headers
    )

    assert response.status_code == 404, response.text
    assert await _count(owner_database, "world_layouts", scenario.project_id) == 0


# ----------------------------------------------------- what it does not do ---


async def test_a_failure_part_way_through_leaves_no_half_built_island(
    client: TestClient,
    actor: Actor,
    factory: UnitOfWorkFactory,
    owner_database: Database,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The layout row and the placements commit together or not at all.

    `ensure_layout` writes before any placement does, so a failure between
    the two is exactly where a partially initialised island would come from.
    One transaction is what makes that impossible, and the only way to prove
    it is to fail on purpose.
    """
    scenario = Scenario(client, actor)
    _add_agent(scenario, actor, "courier")

    async def explode(*_: Any, **__: Any) -> int:
        raise RuntimeError("the insert fell over")

    monkeypatch.setattr(WorldRepository, "place", explode)

    with pytest.raises(RuntimeError):
        await _service(factory).autolayout(
            _principal(scenario, actor), uuid.UUID(scenario.project_id)
        )

    assert await _count(owner_database, "world_layouts", scenario.project_id) == 0
    assert await _count(owner_database, "world_nodes", scenario.project_id) == 0


async def test_laying_out_an_island_writes_no_event_and_no_audit_row(
    client: TestClient, actor: Actor, owner_database: Database
) -> None:
    """`01-DOMAIN-AND-PROTOCOL.md` §10, as an acceptance criterion.

    "Moving a node produces no row in `events` and no row in `audit_log`" -
    and the same holds for placing one. Position is presentation: it is not
    something that happened to the ecosystem, so there is nothing to fold and
    nothing to answer for. Counted before and after rather than asserted to
    be zero, because creating the project and its agent legitimately write
    both.
    """
    scenario = Scenario(client, actor)
    _add_agent(scenario, actor, "courier")
    before = (
        await _count(owner_database, "events", scenario.project_id),
        await _count(owner_database, "audit_log", scenario.workspace_id),
    )

    _lay_out(client, actor, scenario.project_id)

    assert (
        await _count(owner_database, "events", scenario.project_id),
        await _count(owner_database, "audit_log", scenario.workspace_id),
    ) == before
