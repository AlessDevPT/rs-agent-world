"""`GET /v1/projects/{id}/world` - step 7 of Phase 3.

The criterion is that placements and the layout are readable at `viewer` and
that `test_world_separation.py` still passes. The role itself is asserted
generically by `test_role_matrix.py`, which now carries a row for this route;
what is asserted here is the half a role matrix cannot see - that the body is
this project's island, in draw order, with no execution state in it.

**Every placement is inserted as SQL.** Not laziness: nothing in this release
writes a `world_*` row, because the write routes are the island's own
milestone. A test that created one through the API would be testing a route
that does not exist, and one that skipped the insert would assert an empty
list and pass against a handler that returns nothing.
"""

from __future__ import annotations

import uuid
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text
from test_executions_api import Scenario
from test_world_separation import FORBIDDEN_COLUMNS

from agentworld.api.v1.world import LayoutView, PlacementView
from agentworld.infra.db import Database
from helpers import Actor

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


# ------------------------------------------------------------ an empty island ---


async def test_a_project_nobody_has_laid_out_reads_as_null_and_empty(
    client: TestClient, actor: Actor
) -> None:
    """Both keys are present. `layout` is null rather than a default.

    This is every project in a deployment today, since nothing writes these
    tables - so it is the shape the island will meet first, and the one the
    `world` snapshot key carries.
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
