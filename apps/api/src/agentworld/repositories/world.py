"""Queries of the four presentation tables.

Its own module, and that is the island's half of G8. The acceptance criterion
is that deleting `world/phaser/` leaves both suites green, which is a claim
about the frontend; the backend keeps its side of the bargain by putting every
island query in one file that no execution path calls. `unit_of_work.py`
imports this class as it imports every repository, and the only callers of
`UnitOfWork.world()` are `services/world.py` and the snapshot builder in
`api/ws/frames.py`. If `advance()`, a worker or a dispatch ever has to call a
method here, the separation has already been lost.

**The auto-layout is the only write here, and the first write to a `world_*`
table from anywhere under `apps/api/src/`.** Step 7 of Phase 3 added the
reads; the auto-layout route adds `ensure_layout` and `place`, which is the
sentence `08-PHASE-3-READINESS.md` §2.10 had to be corrected for. The rest of
what `03-API-AND-FRONTEND.md` §5 lists - a moved
building, a shaped grid, a drawn route, districts - stays with the island's
own milestone, where there is a client to issue them. A write here writes no
event and no `audit_log` row, which is not an omission but the separation
itself: `01-DOMAIN-AND-PROTOCOL.md` §10 makes "moving a node produces no row
in `events` and no row in `audit_log`" an acceptance criterion.

**`ensure_layout` is also this project's lock**, and every future writer that
chooses or changes a tile must take it - the node routes, and the layout
route insofar as shrinking a grid strands an occupied tile. See its
docstring: the tile uniqueness this module must respect cannot be held by the
constraint alone, because choosing a free tile is a read followed by a write.
"""

from __future__ import annotations

from collections.abc import Sequence
from decimal import Decimal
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

    # -------------------------------------------------------------- writes ---

    async def ensure_layout(self) -> WorldLayout:
        """Create this project's ground if it has none, and lock it.

        **The returned row is locked `FOR UPDATE` until the transaction ends,
        and that lock is how tile uniqueness is kept.** `world_nodes_tile_key`
        can refuse a duplicate tile but cannot stop two callers *choosing* the
        same free one: picking a tile is a read of what is occupied followed by
        a write, and the constraint only sees the write. Serialising on one row
        per project turns the pair into a critical section, so the second
        caller reads the first caller's committed placements and finds those
        tiles taken.

        **What it protects against is a *different* chooser.** Two callers
        with the same view of a project would agree without any lock - by
        inspection, not by a run with the lock removed: the placements read
        hands them the same list, the assignment is deterministic, and
        `place`'s conflict target absorbs the duplicate write. It is a caller
        whose list differs - an agent registered between the two reads, or the
        `PUT …/world/nodes/…` route when it arrives - that can choose a tile
        another caller is about to take, and
        serialisation is the only thing that closes that. Nothing pins it yet;
        `test_two_simultaneous_layouts_place_each_agent_exactly_once` records
        what it does and does not demonstrate.

        The idiom is `EventRepository._ensure_cursor`'s, for the same reason
        and with the same shape: insert if absent, then select `FOR UPDATE`.
        `ON CONFLICT DO NOTHING` does not lock the row it declined to write,
        which is why the lock is taken by the select that follows rather than
        by the insert.

        Every column but the two keys is left to its server default -
        `'island-temperate'`, 24 by 24, `'[]'`, `'[]'`, `'{}'`. Restating them
        here would be the duplication `8b5a971` removed one layer down, and a
        caller that wants a different grid is calling `PUT …/world/layout`,
        which is the island's own milestone.
        """
        project_id = self.scope.require_project()
        await self._session.execute(
            sa.dialects.postgresql.insert(m.WorldLayout)
            .values(workspace_id=self.scope.workspace_id, project_id=project_id)
            .on_conflict_do_nothing(index_elements=["project_id"])
        )
        row = (
            await self._session.execute(
                sa.select(m.WorldLayout)
                .where(m.WorldLayout.project_id == project_id)
                .with_for_update()
            )
        ).scalar_one()
        return _to_layout(row)

    async def place(self, placements: Sequence[WorldPlacement]) -> int:
        """Insert placements, skipping any node already placed.

        Returns how many rows were written, which is what tells a caller
        whether a repeated request did anything.

        **`ON CONFLICT DO NOTHING` is on the primary key, not on the tile.**
        `(project_id, node_kind, node_id)` is the identity of a placed object,
        so the conflict target makes the write idempotent per object: calling
        this twice for one agent leaves the first placement, including a tile
        a person has since moved it to. A conflict on
        `world_nodes_tile_key` is a different matter and is *not* swallowed -
        two objects wanting one tile is a bug in whoever chose the tiles, and
        silently dropping one would hide an agent from its own island. That is
        what `ensure_layout`'s lock exists to prevent.

        Every column the entity carries is written explicitly rather than left
        to a server default, so the row is fully determined by the value that
        was passed in and a caller cannot be surprised by a default it did not
        ask for. `updated_at` is the one exception, because the clock is the
        database's. Nothing type-checks this mapping against `WorldPlacement`:
        a field added there has to be added here too, and no tool will say so.
        """
        if not placements:
            return 0
        result = await self._session.execute(
            sa.dialects.postgresql.insert(m.WorldNode)
            .values(
                [
                    {
                        "workspace_id": p.workspace_id,
                        "project_id": p.project_id,
                        "node_kind": p.node_kind,
                        "node_id": p.node_id,
                        "district_id": p.district_id,
                        "tile_q": p.tile_q,
                        "tile_r": p.tile_r,
                        "width": p.width,
                        "height": p.height,
                        "rotation": p.rotation,
                        "z_order": p.z_order,
                        "building_kind": p.building_kind,
                        "character_kind": p.character_kind,
                        "accent_color": p.accent_color,
                        "icon": p.icon,
                        # `Numeric(3, 2)` wants a `Decimal`; the entity carries
                        # the float a renderer wants. Converted through `str`
                        # so 1.1 stores as 1.10 rather than as the binary
                        # float's long tail, which the column would reject for
                        # scale.
                        "scale": Decimal(str(p.scale)),
                        "auto_assigned": p.auto_assigned,
                        "hidden": p.hidden,
                    }
                    for p in placements
                ]
            )
            .on_conflict_do_nothing(
                index_elements=["project_id", "node_kind", "node_id"],
            )
            # `RETURNING` rather than `rowcount`, which is typed as absent on
            # `Result` and would need a cast. It is also the more exact
            # answer: with `DO NOTHING` only the rows actually inserted come
            # back, so the count cannot include a skipped conflict.
            .returning(m.WorldNode.node_id)
        )
        return len(result.scalars().all())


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
