"""The island's endpoints, and the view model they own.

`GET /v1/projects/{project_id}/world` at viewer+, and
`POST /v1/projects/{project_id}/world/autolayout` at member+. The two differ
by exactly the permission `01-DOMAIN-AND-PROTOCOL.md` §10 names - looking is
`world.read` and a viewer's, changing a placement is `world.update` and a
member's - and they answer with the same body, because what an auto-layout
returns is the island it just built. The `PUT` and `DELETE` routes
`03-API-AND-FRONTEND.md` §5 lists beside them arrive with the client that
issues them.

**These views are the `world` snapshot key.** `api/ws/frames.py` builds that
key from `WorldView.of` rather than from a shape of its own, so the socket and
the `GET` cannot drift - asserted by
`test_the_snapshot_world_key_equals_the_rest_body`. That is what
`21-M5-REALTIME-SPINE.md` meant by saying this step owns the view model.

**No execution state passes through here, by construction.** There is no join
to `agents`, so there is no name, no status and no liveness to leak: a client
takes its objects from the agents listing and its statuses from live deltas.
`test_the_view_names_no_forbidden_column` checks the field names against the
same forbidden list `test_world_separation.py` applies to the tables, so the
rule holds for the API and not only for the schema.
"""

from __future__ import annotations

from typing import Any
from uuid import UUID

from fastapi import APIRouter
from pydantic import BaseModel, ConfigDict

from agentworld.api.deps import CurrentUser, WorldServiceDep
from agentworld.domain.entities import World, WorldLayout, WorldPlacement
from agentworld.domain.enums import WorldNodeKind

router = APIRouter(prefix="/v1/projects/{project_id}/world", tags=["world"])


# ------------------------------------------------------------------- views ---


class LayoutView(BaseModel):
    """The ground: the grid, its terrain and the last camera position."""

    model_config = ConfigDict(from_attributes=True)

    theme: str
    grid_width: int
    grid_height: int
    tiles: list[Any]
    landmarks: list[Any]
    camera: dict[str, Any]

    @classmethod
    def of(cls, layout: WorldLayout) -> LayoutView:
        return cls(
            theme=layout.theme,
            grid_width=layout.grid_width,
            grid_height=layout.grid_height,
            tiles=list(layout.tiles),
            landmarks=list(layout.landmarks),
            camera=dict(layout.camera),
        )


class PlacementView(BaseModel):
    """Where one object stands, and how to draw it.

    `node_kind` and `node_id` are how a client joins this to the thing it
    places - against the agents listing it already holds, not against
    anything this endpoint returns.
    """

    model_config = ConfigDict(from_attributes=True)

    node_kind: WorldNodeKind
    node_id: UUID
    district_id: UUID | None
    tile_q: int
    tile_r: int
    width: int
    height: int
    rotation: int
    z_order: int
    building_kind: str
    character_kind: str | None
    accent_color: str | None
    icon: str | None
    #: A float, not the column's `Numeric(3, 2)`: a `Decimal` field would
    #: serialise as the string `"1.00"` and a renderer wants a number.
    scale: float
    auto_assigned: bool
    hidden: bool

    @classmethod
    def of(cls, placement: WorldPlacement) -> PlacementView:
        return cls(
            node_kind=placement.node_kind,
            node_id=placement.node_id,
            district_id=placement.district_id,
            tile_q=placement.tile_q,
            tile_r=placement.tile_r,
            width=placement.width,
            height=placement.height,
            rotation=placement.rotation,
            z_order=placement.z_order,
            building_kind=placement.building_kind,
            character_kind=placement.character_kind,
            accent_color=placement.accent_color,
            icon=placement.icon,
            scale=placement.scale,
            auto_assigned=placement.auto_assigned,
            hidden=placement.hidden,
        )


class WorldView(BaseModel):
    """One project's island.

    `layout` is `null` until somebody lays the island out. That is still
    every project in a deployment, because the only writer is the
    auto-layout below and nothing invokes it automatically - a client has to
    ask. The key is present and null rather than absent, for the reason
    `21-M5-REALTIME-SPINE.md` gives about the snapshot's empty keys - a client
    that must discover which keys exist is a client that breaks when one
    appears.
    """

    layout: LayoutView | None
    placements: list[PlacementView]

    @classmethod
    def of(cls, world: World) -> WorldView:
        return cls(
            layout=None if world.layout is None else LayoutView.of(world.layout),
            placements=[PlacementView.of(p) for p in world.placements],
        )


# ------------------------------------------------------------------ routes ---


@router.get("", response_model=WorldView, summary="A project's island")
async def read_world(
    project_id: UUID,
    principal: CurrentUser,
    service: WorldServiceDep,
) -> WorldView:
    return WorldView.of(await service.read(principal, project_id))


@router.post(
    "/autolayout",
    response_model=WorldView,
    summary="Place every agent that has no tile yet",
)
async def autolayout(
    project_id: UUID,
    principal: CurrentUser,
    service: WorldServiceDep,
) -> WorldView:
    """200 and the island, not 201 and a location.

    It creates rows, but it is not a factory for a resource a client then
    addresses: the thing it builds *is* `GET …/world`, so the useful answer
    is that body. It is also idempotent - a second call on a laid-out project
    writes nothing and returns the same island - and a 201 would claim a
    creation that did not happen.
    """
    return WorldView.of(await service.autolayout(principal, project_id))
