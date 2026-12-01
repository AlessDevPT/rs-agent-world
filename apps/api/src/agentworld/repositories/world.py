"""Reads of the four presentation tables.

Its own module, and that is the island's half of G8. The acceptance criterion
is that deleting `world/phaser/` leaves both suites green, which is a claim
about the frontend; the backend keeps its side of the bargain by putting every
island query in one file that nothing in the execution path imports. If this
module ever has to be read by `advance()`, a worker or a dispatch, the
separation has already been lost.

**Reads only, for now.** Step 7 of Phase 3 is the read API. The writes - a
moved building, a shaped grid, the auto-layout - are the island's own
milestone (I2, Phase 4) and are what `03-API-AND-FRONTEND.md` lists under
`PUT`. Nothing in this release writes a `world_*` row, which is worth knowing
before reading the endpoint's output: see `WorldRepository.placements`.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

import sqlalchemy as sa

from agentworld.domain.entities import WorldLayout, WorldPlacement
from agentworld.repositories import models as m
from agentworld.repositories.base import ScopedRepository


class WorldRepository(ScopedRepository):
    """One project's island, as the renderer needs it.

    Every query filters on `project_id` explicitly. Row-level security
    isolates a *workspace* and no more - `test_world_separation.py`'s RLS case
    makes that visible, seeing both projects' districts with one workspace
    made visible - so a project-scoped read that leant on RLS alone would
    return a sibling project's island.
    """

    async def layout(self) -> WorldLayout | None:
        """The island's ground, or `None` when nobody has shaped one.

        `None` rather than a default instance. A `GET` must not write, so
        there is no row to return for a project that has never been laid out,
        and inventing one here would restate `'island-temperate'` and 24 in
        Python beside the server defaults that already say them.
        """
        row = (
            await self._session.execute(
                sa.select(m.WorldLayout).where(
                    m.WorldLayout.project_id == self.scope.require_project()
                )
            )
        ).scalar_one_or_none()
        return None if row is None else _to_layout(row)

    async def placements(self) -> Sequence[WorldPlacement]:
        """Everything standing on this project's island, in draw order.

        Ordered by `z_order` and then by tile, so two nodes on the same layer
        come back in a fixed order rather than in whatever order the index
        offered - a renderer that draws a list, and a test that asserts one,
        both need that.

        **Orphans are included.** A node whose referent was deleted still
        holds its tile and is still returned; filtering it out here would make
        the island empty itself in exactly the circumstance the presentation
        tables exist to survive.

        **Nothing joins to `agents`.** No name, no status, no liveness. The
        island takes its objects from `GET /v1/projects/{id}/agents` and its
        statuses from live deltas, which is why the criterion for this step
        names `test_world_separation.py`: a status reaching a client through
        this query would be a cache of execution state with a different
        spelling.
        """
        rows = await self._session.execute(
            sa.select(m.WorldNode)
            .where(m.WorldNode.project_id == self.scope.require_project())
            .order_by(m.WorldNode.z_order, m.WorldNode.tile_q, m.WorldNode.tile_r)
        )
        return [_to_placement(row) for row in rows.scalars().all()]


def _to_layout(row: Any) -> WorldLayout:
    return WorldLayout(
        project_id=row.project_id,
        workspace_id=row.workspace_id,
        theme=row.theme,
        grid_width=row.grid_width,
        grid_height=row.grid_height,
        tiles=tuple(row.tiles or ()),
        landmarks=tuple(row.landmarks or ()),
        camera=dict(row.camera or {}),
        updated_at=row.updated_at,
    )


def _to_placement(row: Any) -> WorldPlacement:
    return WorldPlacement(
        project_id=row.project_id,
        workspace_id=row.workspace_id,
        node_kind=row.node_kind,
        node_id=row.node_id,
        tile_q=row.tile_q,
        tile_r=row.tile_r,
        building_kind=row.building_kind,
        district_id=row.district_id,
        width=row.width,
        height=row.height,
        rotation=row.rotation,
        z_order=row.z_order,
        character_kind=row.character_kind,
        accent_color=row.accent_color,
        icon=row.icon,
        # `Numeric(3, 2)` arrives as a `Decimal`. Converted at this boundary
        # because the entity does not carry a database type and the consumer
        # is a renderer - and because a `Decimal` field serialises to the
        # string `"1.00"` in JSON mode, which a client would have to parse.
        scale=float(row.scale),
        auto_assigned=row.auto_assigned,
        hidden=row.hidden,
        updated_at=row.updated_at,
    )
