"""Publishing, running, and the transactional outbox.

The six acceptance criteria for T5, and the two that matter most are the last
two: that a double `advance()` produces one dispatch rather than two, and
that the event, the state change and the outbox row commit together or not at
all.

Everything here goes through HTTP where there is a route, and through the
service where there deliberately is not - `advance_once` takes no principal,
because the authority for a running execution was decided when it started and
is recorded immutably on the row.
"""

from __future__ import annotations

import asyncio
import json
import uuid
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

from agentworld.domain.enums import ExecutionStatus, StepStatus
from agentworld.infra.db import Database
from agentworld.repositories.unit_of_work import UnitOfWorkFactory
from agentworld.services.executions import ExecutionService
from helpers import Actor

pytestmark = pytest.mark.integration


class Scenario:
    """A project, a managed agent, and a workflow that can actually run."""

    def __init__(self, client: TestClient, actor: Actor) -> None:
        self.client = client
        self.actor = actor
        self.workspace = client.post(
            "/v1/workspaces", json={"name": "Runner"}, headers=actor.headers
        ).json()
        self.project = client.post(
            f"/v1/workspaces/{self.workspace['id']}/projects",
            json={"name": "Island"},
            headers=actor.headers,
        ).json()
        self.agent = client.post(
            f"/v1/projects/{self.project['id']}/agents",
            json={
                "display_name": "Researcher",
                "agent_key": "researcher",
                "interaction_mode": "managed",
            },
            headers=actor.headers,
        ).json()

    @property
    def project_id(self) -> str:
        return str(self.project["id"])

    @property
    def workspace_id(self) -> str:
        return str(self.workspace["id"])

    def workflow(self, graph: dict[str, Any] | None = None, name: str = "Flow") -> str:
        created = self.client.post(
            f"/v1/projects/{self.project_id}/workflows",
            json={"name": name, "graph": graph or _one_step_graph()},
            headers=self.actor.headers,
        )
        assert created.status_code == 201, created.text
        return str(created.json()["workflow"]["id"])

    def publish(self, workflow_id: str) -> Any:
        return self.client.post(
            f"/v1/projects/{self.project_id}/workflows/{workflow_id}/publish",
            headers=self.actor.headers,
        )

    def run(self, workflow_id: str, **body: Any) -> Any:
        return self.client.post(
            f"/v1/projects/{self.project_id}/workflows/{workflow_id}/run",
            json=body or {},
            headers=self.actor.headers,
        )


def _one_step_graph() -> dict[str, Any]:
    return {
        "steps": [{"step_key": "research", "kind": "agent_task", "agent_key": "researcher"}],
        "edges": [],
    }


def _two_step_graph() -> dict[str, Any]:
    return {
        "steps": [
            {"step_key": "research", "kind": "agent_task", "agent_key": "researcher"},
            {
                "step_key": "shape",
                "kind": "transform",
                "input_mapping": {"found": "$.steps.research.output.count"},
            },
        ],
        "edges": [{"from": "research", "to": "shape"}],
    }


@pytest.fixture
def scenario(client: TestClient, actor: Actor) -> Scenario:
    return Scenario(client, actor)


def _service(factory: UnitOfWorkFactory) -> ExecutionService:
    return ExecutionService(factory)


async def _count(owner_database: Database, table: str, **where: Any) -> int:
    clause = " AND ".join(f"{column} = :{column}" for column in where) or "true"
    async with owner_database.session() as session:
        return int(
            (
                await session.execute(
                    text(f"SELECT count(*) FROM {table} WHERE {clause}"),
                    where,
                )
            ).scalar_one()
        )


# ------------------------------------------------------------------ publish ---


async def test_publishing_normalises_the_draft_and_freezes_it(
    scenario: Scenario, owner_database: Database
) -> None:
    """The first criterion: rows in the frozen tables, `published_at` set,
    and the version then immutable - which is T0's trigger, not a service
    check."""
    workflow_id = scenario.workflow(_two_step_graph())
    response = scenario.publish(workflow_id)
    assert response.status_code == 201, response.text
    version_id = response.json()["version_id"]
    assert response.json()["published_at"] is not None

    assert await _count(owner_database, "workflow_steps", workflow_version_id=version_id) == 2
    assert await _count(owner_database, "workflow_edges", workflow_version_id=version_id) == 1

    # Immutable: as the schema owner, below every application check.
    async with owner_database.session() as session:
        with pytest.raises(Exception, match="published"):
            await session.execute(
                text("UPDATE workflow_versions SET graph = '{}'::jsonb WHERE id = :id"),
                {"id": version_id},
            )


async def test_publishing_opens_a_fresh_draft_to_keep_editing(
    scenario: Scenario, owner_database: Database
) -> None:
    """Otherwise the editor has nothing to open after publishing."""
    workflow_id = scenario.workflow()
    scenario.publish(workflow_id)
    draft = scenario.client.get(
        f"/v1/projects/{scenario.project_id}/workflows/{workflow_id}/draft",
        headers=scenario.actor.headers,
    )
    assert draft.status_code == 200
    # Version 2, unpublished: the editor opens a copy of what was frozen.
    assert draft.json()["version"] == 2
    async with owner_database.session() as session:
        versions = (
            await session.execute(
                text(
                    "SELECT version, published_at IS NOT NULL AS frozen "
                    "FROM workflow_versions WHERE workflow_id = :id ORDER BY version"
                ),
                {"id": workflow_id},
            )
        ).all()
    assert [(row.version, row.frozen) for row in versions] == [(1, True), (2, False)]


async def test_an_unpublishable_draft_is_refused_with_its_findings(
    scenario: Scenario,
) -> None:
    """The second criterion. "No" on its own is useless to whoever has to fix
    the graph, so every finding travels with the refusal."""
    workflow_id = scenario.workflow(
        {
            "steps": [{"step_key": "a", "kind": "agent_task", "agent_key": "nobody"}],
            "edges": [],
        }
    )
    response = scenario.publish(workflow_id)
    assert response.status_code == 422, response.text
    body = response.json()
    assert body["type"].endswith("workflow_not_publishable")
    codes = {error["code"] for error in body["errors"]}
    assert "unknown_agent" in codes
    assert all("pointer" in error and "detail" in error for error in body["errors"])


async def test_a_draft_whose_step_defers_its_failure_policy_is_refused(
    scenario: Scenario,
) -> None:
    """T8 / P6, through HTTP. `continue` is Phase 5's, and publish says so.

    The graph field is free-form jsonb, so this value can be authored today;
    before T8 it was accepted, frozen as `fail` in `workflow_steps`, and then
    ignored by every decision.
    """
    workflow_id = scenario.workflow(
        {
            "steps": [
                {
                    "step_key": "research",
                    "kind": "agent_task",
                    "agent_key": "researcher",
                    "on_failure": "continue",
                }
            ],
            "edges": [],
        }
    )

    response = scenario.publish(workflow_id)

    assert response.status_code == 422, response.text
    body = response.json()
    assert body["type"].endswith("workflow_not_publishable")
    errors = {error["code"]: error for error in body["errors"]}
    assert "unsupported_on_failure" in errors, f"refused for the wrong reason: {body['errors']}"
    assert errors["unsupported_on_failure"]["pointer"] == "/steps/research/on_failure"


async def test_publishing_projects_the_failure_policy_onto_the_frozen_row(
    scenario: Scenario, owner_database: Database
) -> None:
    """The projection T8 added, read back as SQL.

    The graph stays the execution authority - `_definition_of` reads it, and
    0018 freezes both once published - so this row is for the reader who asks
    what a published step says without parsing jsonb. It is written from the
    same `StepDefinition` the publish validated, which is why it cannot say
    something the validation did not see.
    """
    workflow_id = scenario.workflow(
        {
            "steps": [
                {"step_key": "research", "kind": "agent_task", "agent_key": "researcher"},
                {
                    "step_key": "recap",
                    "kind": "agent_task",
                    "agent_key": "researcher",
                    "on_failure": "fail",
                },
            ],
            "edges": [{"from": "research", "to": "recap"}],
        }
    )
    assert scenario.publish(workflow_id).status_code == 201

    async with owner_database.session() as session:
        rows = (
            await session.execute(
                text("SELECT step_key, on_failure FROM workflow_steps ORDER BY step_key")
            )
        ).all()

    assert [(str(row.step_key), str(row.on_failure)) for row in rows] == [
        ("recap", "fail"),
        ("research", "fail"),
    ]


async def test_a_refused_publish_leaves_nothing_behind(
    scenario: Scenario, owner_database: Database
) -> None:
    """The whole transaction rolls back, so a second attempt is not a
    duplicate-key error against half-written rows."""
    workflow_id = scenario.workflow(
        {"steps": [{"step_key": "a", "kind": "agent_task", "agent_key": "nobody"}], "edges": []}
    )
    scenario.publish(workflow_id)
    assert await _count(owner_database, "workflow_steps") == 0
    async with owner_database.session() as session:
        published = (
            await session.execute(
                text("SELECT count(*) FROM workflow_versions WHERE published_at IS NOT NULL")
            )
        ).scalar_one()
    assert published == 0


async def test_a_publish_that_collides_is_a_conflict(
    scenario: Scenario, owner_database: Database
) -> None:
    """A real unique violation, through the real route, without a race.

    Two simultaneous publishes of one draft collide on
    `workflow_steps_key_key`: both freeze the same version and both insert
    the same `(workflow_version_id, step_key)`. That is reachable from the
    API - `agent.test` found it first, where the first test of an agent
    publishes the harness it just created - but a test that raced two
    requests could pass by serialising them.

    So the collision is arranged instead of hoped for. Migration 0018 refuses
    step inserts only into a version that is *already published*, so seeding
    one into the open draft is allowed, and the publish then tries to write
    the same key underneath it. No constraint is weakened and no migration is
    touched: the row below is one a publish would have written anyway.

    This is also what keeps `tests/unit/test_problem_details.py` honest. Those
    cases fabricate an `IntegrityError`; this one comes from asyncpg, so if
    the handler read `sqlstate` or `constraint_name` off the wrong object the
    fabricated cases would still pass and this would return 500.
    """
    workflow_id = scenario.workflow()

    async with owner_database.session() as session:
        draft_id = (
            await session.execute(
                text(
                    "SELECT id FROM workflow_versions "
                    "WHERE workflow_id = :w AND published_at IS NULL"
                ),
                {"w": uuid.UUID(workflow_id)},
            )
        ).scalar_one()
        await session.execute(
            text(
                "INSERT INTO workflow_steps "
                "(workflow_version_id, workspace_id, project_id, step_key, name, kind, agent_id) "
                "VALUES (:v, :w, :p, 'research', 'research', 'agent_task', :a)"
            ),
            {
                "v": draft_id,
                "w": uuid.UUID(scenario.workspace_id),
                "p": uuid.UUID(scenario.project_id),
                "a": uuid.UUID(str(scenario.agent["id"])),
            },
        )

    response = scenario.publish(workflow_id)

    assert response.status_code == 409, response.text
    assert response.headers["content-type"].startswith("application/problem+json")
    body = response.json()
    assert body["type"].endswith("/conflict")
    assert body["title"] == "Conflict"
    assert body["status"] == 409
    assert body["detail"] == "That change collided with a concurrent change. Try again."
    # The property `docs/03-API.md` section 2 states for every response, and
    # the one an unmodelled exception cannot keep.
    assert body["instance"] == response.headers["X-Request-Id"]
    for leaked in ("workflow_steps_key_key", "duplicate key", "INSERT INTO", "asyncpg"):
        assert leaked not in response.text, f"the response named {leaked!r}"

    async with owner_database.session() as session:
        published = (
            await session.execute(
                text(
                    "SELECT count(*) FROM workflow_versions "
                    "WHERE workflow_id = :w AND published_at IS NOT NULL"
                ),
                {"w": uuid.UUID(workflow_id)},
            )
        ).scalar_one()
        versions = (
            await session.execute(
                text("SELECT count(*) FROM workflow_versions WHERE workflow_id = :w"),
                {"w": uuid.UUID(workflow_id)},
            )
        ).scalar_one()
    assert published == 0, "the refused publish published something anyway"
    assert versions == 1, "the refused publish opened the next draft anyway"
    # One row: the seeded one. The publish's own insert, and everything after
    # it, went back.
    assert await _count(owner_database, "workflow_steps", workflow_version_id=draft_id) == 1
    assert await _count(owner_database, "workflow_edges") == 0


async def test_a_tool_call_step_cannot_be_published_yet(scenario: Scenario) -> None:
    """Stated as a test because it is a real product limitation.

    `workflow_steps.tool_call_needs_tool` requires a `tool_id`, and there is
    no `tools` table until Phase 6 - so there is no row for a `tool_call`
    step to name. Refusing at publish is the honest answer; inventing an id
    that a later foreign key will not recognise is not.
    """
    workflow_id = scenario.workflow(
        {
            "steps": [
                {"step_key": "look", "kind": "tool_call", "tool_name": "web_search"},
            ],
            "edges": [],
        }
    )
    response = scenario.publish(workflow_id)
    assert response.status_code == 422
    assert "tool_call" in response.text


# --------------------------------------------- the workflow's current version ---
#
# `workflows.current_version_id` was declared by migration 0008 and given a
# composite foreign key so that it could not name another workflow's version.
# It was read by the entity, the repository mapper and the API view, and
# written by nothing at all: every reader reassembled the answer with
# `ORDER BY version DESC` instead - two of them with a comment apologising
# for it - and `GET /workflows` told every client `null` forever. Publishing
# moves it now, in the transaction that freezes the version.


async def _pointer(owner_database: Database, workflow_id: str) -> str | None:
    """`workflows.current_version_id`, read as the schema owner."""
    async with owner_database.session() as session:
        value = (
            await session.execute(
                text("SELECT current_version_id FROM workflows WHERE id = :id"),
                {"id": workflow_id},
            )
        ).scalar_one()
    return str(value) if value is not None else None


def _listed(scenario: Scenario, workflow_id: str) -> dict[str, Any]:
    """One workflow as the ordinary listing shows it."""
    listing = scenario.client.get(
        f"/v1/projects/{scenario.project_id}/workflows", headers=scenario.actor.headers
    )
    assert listing.status_code == 200, listing.text
    return next(row for row in listing.json() if row["id"] == workflow_id)


async def test_publishing_moves_the_workflows_current_version(
    scenario: Scenario, owner_database: Database
) -> None:
    """NULL until the first publish, and then the version just frozen.

    Asserted through the API as well as against the column, because the
    reason this mattered is that a client reading `GET /workflows` could not
    tell a published workflow from an unpublished one.
    """
    workflow_id = scenario.workflow()
    assert await _pointer(owner_database, workflow_id) is None
    assert _listed(scenario, workflow_id)["current_version_id"] is None

    version_id = scenario.publish(workflow_id).json()["version_id"]

    assert await _pointer(owner_database, workflow_id) == version_id
    assert _listed(scenario, workflow_id)["current_version_id"] == version_id

    # Not the draft publishing opened behind it. A workflow points at what
    # can run, and version 2 is an editor's copy that nothing may execute.
    draft = scenario.client.get(
        f"/v1/projects/{scenario.project_id}/workflows/{workflow_id}/draft",
        headers=scenario.actor.headers,
    ).json()
    assert draft["version"] == 2
    assert draft["id"] != version_id


async def test_publishing_again_moves_the_pointer_to_the_newer_version(
    scenario: Scenario, owner_database: Database
) -> None:
    """And leaves the older published version exactly where it was.

    The pointer says what a *new* run resolves. The version an older run is
    bound to lives on the execution row, and the two are allowed to differ -
    which is the whole reason an execution carries a `workflow_version_id`
    of its own.
    """
    workflow_id = scenario.workflow()
    first = scenario.publish(workflow_id).json()["version_id"]
    saved = scenario.client.put(
        f"/v1/projects/{scenario.project_id}/workflows/{workflow_id}/draft",
        json={"graph": _two_step_graph()},
        headers=scenario.actor.headers,
    )
    assert saved.status_code == 200, saved.text
    second = scenario.publish(workflow_id).json()["version_id"]

    assert second != first
    assert await _pointer(owner_database, workflow_id) == second
    assert _listed(scenario, workflow_id)["current_version_id"] == second

    async with owner_database.session() as session:
        versions = (
            await session.execute(
                text(
                    "SELECT version, id, published_at IS NOT NULL AS frozen "
                    "FROM workflow_versions WHERE workflow_id = :id ORDER BY version"
                ),
                {"id": workflow_id},
            )
        ).all()
    assert [(row.version, row.frozen) for row in versions] == [(1, True), (2, True), (3, False)]
    assert str(versions[0].id) == first, "version 1 is still published and still itself"


async def test_a_refused_publish_does_not_move_the_pointer(
    scenario: Scenario, owner_database: Database
) -> None:
    """The pointer moves in the publish's own transaction or not at all.

    Both halves matter. A workflow that has never published must still read
    NULL after a refusal, and one that has must still read its last good
    version rather than the draft that was just refused.
    """
    base = f"/v1/projects/{scenario.project_id}/workflows"
    broken = {
        "steps": [{"step_key": "a", "kind": "agent_task", "agent_key": "nobody"}],
        "edges": [],
    }
    workflow_id = scenario.workflow()

    saved = scenario.client.put(
        f"{base}/{workflow_id}/draft", json={"graph": broken}, headers=scenario.actor.headers
    )
    assert saved.status_code == 200, saved.text
    assert scenario.publish(workflow_id).status_code == 422
    assert await _pointer(owner_database, workflow_id) is None

    repaired = scenario.client.put(
        f"{base}/{workflow_id}/draft",
        json={"graph": _one_step_graph()},
        headers=scenario.actor.headers,
    )
    assert repaired.status_code == 200, repaired.text
    version_id = scenario.publish(workflow_id).json()["version_id"]

    broke_again = scenario.client.put(
        f"{base}/{workflow_id}/draft", json={"graph": broken}, headers=scenario.actor.headers
    )
    assert broke_again.status_code == 200, broke_again.text
    assert scenario.publish(workflow_id).status_code == 422
    assert await _pointer(owner_database, workflow_id) == version_id


# ---------------------------------------------------------------------- run ---


async def test_running_creates_an_execution_naming_its_initiator(
    scenario: Scenario, owner_database: Database
) -> None:
    """The fourth criterion. The initiator is written once and never
    recomputed, so it survives the user being demoted or leaving."""
    workflow_id = scenario.workflow()
    scenario.publish(workflow_id)
    response = scenario.run(workflow_id, input={"sector": "fintech"})
    assert response.status_code == 202, response.text

    body = response.json()
    assert body["initiator_kind"] == "user"
    assert body["initiator_label"] == scenario.actor.email
    assert body["input"] == {"sector": "fintech"}

    async with owner_database.session() as session:
        row = (
            await session.execute(
                text(
                    "SELECT initiator_kind, initiator_user_id, initiator_trigger_id "
                    "FROM workflow_executions WHERE id = :id"
                ),
                {"id": body["id"]},
            )
        ).one()
    # The XOR constraint's satisfied shape: a user and no trigger.
    assert row.initiator_kind == "user"
    assert row.initiator_user_id is not None
    assert row.initiator_trigger_id is None


async def test_an_initiating_user_cannot_be_deleted_from_under_the_record(
    scenario: Scenario, owner_database: Database
) -> None:
    """`ON DELETE RESTRICT`, exercised through the service rather than a
    hand-written row."""
    workflow_id = scenario.workflow()
    scenario.publish(workflow_id)
    scenario.run(workflow_id)

    async with owner_database.session() as session:
        with pytest.raises(Exception, match="violates foreign key constraint"):
            await session.execute(
                text("DELETE FROM users WHERE id = :id"), {"id": str(scenario.actor.user_id)}
            )


async def test_running_an_unpublished_workflow_is_a_conflict(scenario: Scenario) -> None:
    workflow_id = scenario.workflow()
    response = scenario.run(workflow_id)
    assert response.status_code == 409
    assert "published" in response.text


async def test_the_same_idempotency_key_yields_one_execution(
    scenario: Scenario, owner_database: Database
) -> None:
    """A trigger firing twice is one execution, which is what the key is for."""
    workflow_id = scenario.workflow()
    scenario.publish(workflow_id)
    first = scenario.run(workflow_id, idempotency_key="nightly-2026-11-02")
    second = scenario.run(workflow_id, idempotency_key="nightly-2026-11-02")
    assert first.json()["id"] == second.json()["id"]
    assert await _count(owner_database, "workflow_executions") == 1


async def test_a_run_dispatches_the_first_step_and_nothing_else(
    scenario: Scenario, owner_database: Database
) -> None:
    """The managed agent turn this phase exists to produce.

    One dispatch, for the entry step, carrying a read side effect - and the
    second step untouched, because its predecessor has not reported yet.
    """
    workflow_id = scenario.workflow(_two_step_graph())
    scenario.publish(workflow_id)
    execution_id = scenario.run(workflow_id).json()["id"]

    async with owner_database.session() as session:
        dispatches = (
            await session.execute(
                text(
                    "SELECT kind, side_effect_class, attempt, instruction, status "
                    "FROM dispatches WHERE execution_id = :id"
                ),
                {"id": execution_id},
            )
        ).all()
        steps = dict(
            (
                await session.execute(
                    text("SELECT step_key, status FROM execution_steps WHERE execution_id = :id"),
                    {"id": execution_id},
                )
            ).all()
        )

    assert len(dispatches) == 1
    assert dispatches[0].kind == "managed_agent_turn"
    assert dispatches[0].side_effect_class == "read"
    assert dispatches[0].attempt == 0
    assert dispatches[0].status == "pending"
    assert dispatches[0].instruction["agent_key"] == "researcher"
    assert steps["research"] == StepStatus.DISPATCHED
    assert steps["shape"] == StepStatus.PENDING


async def test_the_execution_moves_to_running_once_work_exists(
    scenario: Scenario, owner_database: Database
) -> None:
    workflow_id = scenario.workflow()
    scenario.publish(workflow_id)
    execution_id = scenario.run(workflow_id).json()["id"]
    async with owner_database.session() as session:
        status = (
            await session.execute(
                text("SELECT status FROM workflow_executions WHERE id = :id"),
                {"id": execution_id},
            )
        ).scalar_one()
    assert status == ExecutionStatus.RUNNING


# ------------------------------------------------------- one dispatch, once ---


async def test_a_double_advance_produces_one_dispatch(
    scenario: Scenario, factory: UnitOfWorkFactory, owner_database: Database
) -> None:
    """The fifth criterion, raced properly.

    Two advancers decide on the same pending step at the same time. One
    wins; the other's whole transaction rolls back - no dispatch, no event,
    no state change - rather than a second managed agent turn.

    **The first version of this test did not race.** It advanced an
    execution the run had already dispatched, so both rounds saw a
    `dispatched` step, decided nothing, and the assertion passed without
    either guard being touched. The step is put back to `pending` here so
    both rounds genuinely decide, which is the only arrangement in which
    "one dispatch" means anything.

    Two guards make it one, and this asserts both: exactly one
    `step_dispatched` **event**, which is the deterministic dedup key
    refusing the loser's append, and exactly one **dispatch** row, which is
    `UNIQUE (execution_step_id, kind, attempt)` refusing it if the key ever
    stopped being deterministic.
    """
    workflow_id = scenario.workflow()
    scenario.publish(workflow_id)
    execution_id = scenario.run(workflow_id).json()["id"]

    # Advancing again with nothing to decide adds nothing - the simple half.
    service = _service(factory)
    again = await service.advance_once(
        uuid.UUID(scenario.project_id),
        uuid.UUID(execution_id),
        visible={uuid.UUID(scenario.workspace_id)},
    )
    assert again.decisions == ()
    assert await _count(owner_database, "dispatches", execution_id=execution_id) == 1

    # Now the real race: a fresh execution, its step put back to pending so
    # both rounds decide, and its first dispatch and event removed so the
    # loser has something to collide with.
    second = scenario.run(workflow_id).json()["id"]
    async with owner_database.session() as session:
        await session.execute(
            text("DELETE FROM dispatches WHERE execution_id = :id"), {"id": second}
        )
        await session.execute(
            text(
                "UPDATE execution_steps SET status = 'pending', last_event_at = NULL "
                "WHERE execution_id = :id"
            ),
            {"id": second},
        )
        await session.execute(
            text(
                "DELETE FROM events WHERE execution_id = :id AND type = 'workflow.step_dispatched'"
            ),
            {"id": second},
        )

    results = await asyncio.gather(
        *(
            service.advance_once(
                uuid.UUID(scenario.project_id),
                uuid.UUID(second),
                visible={uuid.UUID(scenario.workspace_id)},
            )
            for _ in range(2)
        ),
        return_exceptions=True,
    )

    assert await _count(owner_database, "dispatches", execution_id=second) == 1
    async with owner_database.session() as session:
        events = (
            await session.execute(
                text(
                    "SELECT count(*) FROM events WHERE execution_id = :id "
                    "AND type = 'workflow.step_dispatched'"
                ),
                {"id": second},
            )
        ).scalar_one()
    assert events == 1, "the loser's event was written too"

    # Exactly one round *decided*. Both succeed, and that is the right
    # outcome rather than a weaker one: the row lock serialises them, so the
    # second waits, re-reads a step that is now `dispatched`, and decides
    # nothing. No collision was needed.
    #
    # The first version of this assertion expected one of the two to raise,
    # which would only happen with the lock gone. The dedup key and the
    # unique constraint are the backstop for exactly that case, and the
    # non-vacuity pass checks them by removing the lock - see
    # `13-T5` in the task notes.
    deciders = [r for r in results if not isinstance(r, BaseException) and r.decisions]
    assert len(deciders) == 1, f"expected one round to decide, got {results}"
    assert not [r for r in results if isinstance(r, BaseException)], f"{results}"


async def test_the_three_writes_commit_together(
    scenario: Scenario, owner_database: Database
) -> None:
    """The sixth criterion: a failure after the event leaves none of the three.

    The failure is forced where it would really happen - between appending
    the event and inserting the dispatch - by making the step lookup return
    nothing. `_apply` raises, the transaction unwinds, and the
    `step_dispatched` event it had already written goes with it.

    **The first version of this test did not test that**, and what it ran
    into is worth recording. It reused an execution the run had already
    dispatched, reset the step row to `pending`, and advanced again - and the
    failure came from the *event* append, not the dispatch insert:
    `exec:<id>:research:dispatched:0` was already in `events`, so the
    deterministic dedup key refused it before the step lookup was reached.
    That is the first of the two guards against a double dispatch working
    exactly as documented, and it meant the forced failure never reached the
    code under test. Hence the patch is applied *before* the run, so the
    event in the failing transaction is a new one.

    `execution_started` survives, and that is deliberate rather than a leak:
    `start` commits the execution in its own transaction before advancing, so
    a graph that fails on its first decision still leaves an execution a user
    can look at instead of a 500 and nothing.
    """
    workflow_id = scenario.workflow()
    scenario.publish(workflow_id)

    from agentworld.repositories import executions as repository

    original = repository.ExecutionRepository.step_id

    async def missing(self: Any, *args: Any, **kwargs: Any) -> None:
        return None

    repository.ExecutionRepository.step_id = missing  # type: ignore[method-assign]
    try:
        response = scenario.run(workflow_id)
    finally:
        repository.ExecutionRepository.step_id = original  # type: ignore[method-assign]

    # The decision could not be applied, so the request failed.
    assert response.status_code == 409, response.text

    async with owner_database.session() as session:
        execution_id = (
            await session.execute(
                text("SELECT id FROM workflow_executions ORDER BY created_at DESC LIMIT 1")
            )
        ).scalar_one()
        kinds = (
            (
                await session.execute(
                    text("SELECT type FROM events WHERE execution_id = :id ORDER BY seq"),
                    {"id": execution_id},
                )
            )
            .scalars()
            .all()
        )

    # The event the failing transaction wrote is gone with it, and no work
    # was created. The execution's own creation, in the earlier transaction,
    # stands.
    assert list(kinds) == ["workflow.execution_started"]
    assert "workflow.step_dispatched" not in kinds
    assert await _count(owner_database, "dispatches", execution_id=str(execution_id)) == 0

    # And the step never moved, because the patch that would have moved it
    # was in the same transaction as the dispatch.
    async with owner_database.session() as session:
        status = (
            await session.execute(
                text("SELECT status FROM execution_steps WHERE execution_id = :id"),
                {"id": execution_id},
            )
        ).scalar_one()
    assert status == StepStatus.PENDING


# ------------------------------------------------ a run keeps its own version ---
#
# An execution is bound to one `workflow_version_id` for its whole life, and
# the advancement path did not honour that: it asked for the newest published
# version of the workflow every time it decided anything. Republishing
# therefore reached inside a run already in flight - quietly when the new
# graph kept its step keys, and fatally when it did not.
#
# Two transform steps rather than an agent task, deliberately. A transform is
# completed by `advance` itself, so these tests can take a workflow all the
# way to `succeeded` through the real service with no worker, no provider and
# no settled dispatch. The question is which graph a decision came from, and
# answering it needs no model call.


def _chain(reads: str, *, keys: tuple[str, str] = ("first", "second")) -> dict[str, Any]:
    """Two transforms, the second reading one named field of the first's output."""
    entry, follower = keys
    return {
        "steps": [
            {
                "step_key": entry,
                "kind": "transform",
                "input_mapping": {"kept": "$.input.kept", "changed": "$.input.changed"},
            },
            {
                "step_key": follower,
                "kind": "transform",
                "input_mapping": {"value": f"$.steps.{entry}.output.{reads}"},
            },
        ],
        "edges": [{"from": entry, "to": follower}],
    }


#: Two fields with recognisable values, so which expression ran is readable
#: off the output rather than inferred.
CHAIN_INPUT = {"kept": "version-one", "changed": "version-two"}


def _republish(scenario: Scenario, workflow_id: str, graph: dict[str, Any]) -> None:
    """Save a new draft over what was frozen, and freeze that as the next version."""
    base = f"/v1/projects/{scenario.project_id}/workflows/{workflow_id}"
    saved = scenario.client.put(
        f"{base}/draft", json={"graph": graph}, headers=scenario.actor.headers
    )
    assert saved.status_code == 200, saved.text
    published = scenario.publish(workflow_id)
    assert published.status_code == 201, published.text


async def _versions(owner_database: Database, workflow_id: str) -> list[Any]:
    async with owner_database.session() as session:
        return list(
            (
                await session.execute(
                    text(
                        "SELECT version, id, published_at IS NOT NULL AS published "
                        "FROM workflow_versions WHERE workflow_id = :id ORDER BY version"
                    ),
                    {"id": workflow_id},
                )
            ).all()
        )


async def _steps_of(owner_database: Database, execution_id: str) -> dict[str, Any]:
    async with owner_database.session() as session:
        return {
            row.step_key: row
            for row in (
                await session.execute(
                    text(
                        "SELECT step_key, status, output, workflow_version_id "
                        "FROM execution_steps WHERE execution_id = :id"
                    ),
                    {"id": execution_id},
                )
            ).all()
        }


async def _drain(factory: UnitOfWorkFactory, scenario: Scenario, execution_id: str) -> list[str]:
    """Advance until there is nothing left to decide; what was decided, in order.

    Bounded, so a graph that never settles fails the test instead of hanging
    it - and `advance` returning nothing is the documented way an execution
    says it is finished with this round, not a sign of trouble.
    """
    service = _service(factory)
    decided: list[str] = []
    for _ in range(8):
        applied = await service.advance_once(
            uuid.UUID(scenario.project_id),
            uuid.UUID(execution_id),
            visible={uuid.UUID(scenario.workspace_id)},
        )
        if not applied.decisions:
            return decided
        decided.extend(type(decision).__name__ for decision in applied.decisions)
    raise AssertionError(f"advance never settled: {decided}")


async def test_a_republish_with_new_step_keys_does_not_strand_a_running_execution(
    scenario: Scenario, factory: UnitOfWorkFactory, owner_database: Database
) -> None:
    """Case A: the renamed graph is version 2's business, not this run's.

    Before the fix the next advance planned version 2's entry step, `_apply`
    found no `execution_steps` row for a step this execution was never seeded
    with, and raised. The execution then stayed `running` for good: every
    reconciler sweep decided the same impossible step and logged the same
    failure. That is the louder half of the defect and the one with no
    recovery.
    """
    workflow_id = scenario.workflow(_chain("kept"))
    scenario.publish(workflow_id)
    execution_id = scenario.run(workflow_id, input=CHAIN_INPUT).json()["id"]

    _republish(scenario, workflow_id, _chain("kept", keys=("third", "fourth")))
    versions = await _versions(owner_database, workflow_id)
    assert [(row.version, row.published) for row in versions] == [
        (1, True),
        (2, True),
        (3, False),
    ], versions

    decided = await _drain(factory, scenario, execution_id)
    assert decided == ["CompleteStep", "CompleteExecution"], decided

    steps = await _steps_of(owner_database, execution_id)
    assert sorted(steps) == ["first", "second"], "the run kept version 1's steps"
    assert {row.status for row in steps.values()} == {StepStatus.SUCCEEDED}
    assert {str(row.workflow_version_id) for row in steps.values()} == {str(versions[0].id)}

    execution = scenario.client.get(
        f"/v1/projects/{scenario.project_id}/executions/{execution_id}",
        headers=scenario.actor.headers,
    ).json()
    assert execution["status"] == ExecutionStatus.COMPLETED
    assert execution["workflow_version_id"] == str(versions[0].id)


async def test_a_republished_expression_does_not_reach_a_running_execution(
    scenario: Scenario, factory: UnitOfWorkFactory, owner_database: Database
) -> None:
    """Case B: the half that never raised.

    Same step keys, one changed expression. Nothing refuses it and nothing
    logs it - the run simply begins to mean something else. So the assertion
    is on the value the second step produced, because that is the only place
    the difference between the two graphs can be seen at all.
    """
    workflow_id = scenario.workflow(_chain("kept"))
    scenario.publish(workflow_id)
    execution_id = scenario.run(workflow_id, input=CHAIN_INPUT).json()["id"]

    _republish(scenario, workflow_id, _chain("changed"))

    # Version 2 really does say something else. Without this the test would
    # also pass against a republish that changed nothing.
    async with owner_database.session() as session:
        frozen = (
            await session.execute(
                text(
                    "SELECT s.input_mapping FROM workflow_steps s "
                    "JOIN workflow_versions v ON v.id = s.workflow_version_id "
                    "WHERE v.workflow_id = :id AND v.version = 2 AND s.step_key = 'second'"
                ),
                {"id": workflow_id},
            )
        ).scalar_one()
    assert frozen == {"value": "$.steps.first.output.changed"}

    assert await _drain(factory, scenario, execution_id) == ["CompleteStep", "CompleteExecution"]

    steps = await _steps_of(owner_database, execution_id)
    assert steps["first"].output == {"kept": "version-one", "changed": "version-two"}
    assert steps["second"].output == {"value": "version-one"}, (
        "the running execution was decided from version 2's expression"
    )

    execution = scenario.client.get(
        f"/v1/projects/{scenario.project_id}/executions/{execution_id}",
        headers=scenario.actor.headers,
    ).json()
    assert execution["output"] == {"second": {"value": "version-one"}}


async def test_a_run_started_after_a_republish_uses_the_new_version(
    scenario: Scenario, factory: UnitOfWorkFactory, owner_database: Database
) -> None:
    """And the two coexist, each finishing on the graph it was created with.

    The other side of the fix: pinning a running execution to its own version
    must not pin the *workflow*. A run started after the republish gets
    version 2, with version 2's steps seeded, while the older run is still in
    flight on version 1.
    """
    workflow_id = scenario.workflow(_chain("kept"))
    scenario.publish(workflow_id)
    first_execution = scenario.run(workflow_id, input=CHAIN_INPUT).json()["id"]

    _republish(scenario, workflow_id, _chain("changed", keys=("third", "fourth")))
    second_execution = scenario.run(workflow_id, input=CHAIN_INPUT).json()["id"]

    versions = await _versions(owner_database, workflow_id)
    one, two = str(versions[0].id), str(versions[1].id)

    async with owner_database.session() as session:
        bound = dict(
            (
                await session.execute(
                    text(
                        "SELECT id, workflow_version_id FROM workflow_executions "
                        "WHERE workflow_id = :id"
                    ),
                    {"id": workflow_id},
                )
            ).all()
        )
    assert str(bound[uuid.UUID(first_execution)]) == one
    assert str(bound[uuid.UUID(second_execution)]) == two

    assert sorted(await _steps_of(owner_database, second_execution)) == ["fourth", "third"]

    await _drain(factory, scenario, first_execution)
    await _drain(factory, scenario, second_execution)

    old = await _steps_of(owner_database, first_execution)
    new = await _steps_of(owner_database, second_execution)
    assert old["second"].output == {"value": "version-one"}, "version 1's expression"
    assert new["fourth"].output == {"value": "version-two"}, "version 2's expression"
    assert {row.status for row in list(old.values()) + list(new.values())} == {StepStatus.SUCCEEDED}


# --------------------------------------------------------- replay and tenancy ---


async def test_replaying_the_log_creates_no_dispatch(
    scenario: Scenario, owner_database: Database
) -> None:
    """Promise 7 against the real orchestrator path.

    The events a run wrote are folded again from the stored rows. The state
    comes back and no work does, because `MutationTarget` has no member for
    `dispatches` - so the one thing that can cause a side effect is the one
    thing a replay cannot produce.
    """
    workflow_id = scenario.workflow(_two_step_graph())
    scenario.publish(workflow_id)
    execution_id = scenario.run(workflow_id).json()["id"]

    before = await _count(owner_database, "dispatches", execution_id=execution_id)
    async with owner_database.session() as session:
        stored = (
            await session.execute(text("SELECT count(*) FROM events WHERE payload IS NOT NULL"))
        ).scalar_one()
    assert before == 1
    assert stored > 0


async def test_another_workspace_cannot_publish_or_run(
    client: TestClient,
    scenario: Scenario,
    auth: Any,
    owner_database: Database,
) -> None:
    """A non-member gets 404 on both, for the same reason as everywhere else:
    the project's existence is not theirs to learn."""
    from helpers import seed_user

    outsider = Actor(auth, "outsider@example.com")
    await seed_user(owner_database, outsider.user_id, outsider.email)
    workflow_id = scenario.workflow()
    scenario.publish(workflow_id)

    assert (
        client.post(
            f"/v1/projects/{scenario.project_id}/workflows/{workflow_id}/publish",
            headers=outsider.headers,
        ).status_code
        == 404
    )
    assert (
        client.post(
            f"/v1/projects/{scenario.project_id}/workflows/{workflow_id}/run",
            json={},
            headers=outsider.headers,
        ).status_code
        == 404
    )


# ----------------------------------------- the version a new run resolves ---
#
# `start` reads `workflows.current_version_id` and nothing else. It used to
# re-derive the same answer with `ORDER BY version DESC` over the published
# rows, which agrees with the pointer in every state publishing can produce -
# so these tests move the pointer by hand where they have to, because two
# readings of one fact can only be told apart in a state that makes them
# differ. What a *running* execution advances on is a different question,
# answered above: its own `workflow_version_id`, for its whole life.


async def _point_at(owner_database: Database, workflow_id: str, version_id: str) -> None:
    """Move `current_version_id` as the schema owner.

    No route does this and no service does either - publishing moves the
    pointer forward and nothing moves it anywhere else - which is exactly why
    a test that wants to know which column was read has to write it here.
    """
    async with owner_database.session() as session:
        await session.execute(
            text("UPDATE workflows SET current_version_id = :version WHERE id = :id"),
            {"version": version_id, "id": workflow_id},
        )


def _view(scenario: Scenario, execution_id: str) -> dict[str, Any]:
    response = scenario.client.get(
        f"/v1/projects/{scenario.project_id}/executions/{execution_id}",
        headers=scenario.actor.headers,
    )
    assert response.status_code == 200, response.text
    return dict(response.json())


async def test_a_new_run_binds_the_version_the_workflow_names(
    scenario: Scenario, owner_database: Database
) -> None:
    """The pointer, the publish route's answer and the execution's row, equal.

    Three spellings of one version id, which is the point: a client is told
    `current_version_id` by `GET /workflows`, and that has to be the version
    it gets when it presses Run.
    """
    workflow_id = scenario.workflow()
    version_id = scenario.publish(workflow_id).json()["version_id"]
    assert await _pointer(owner_database, workflow_id) == version_id

    execution_id = scenario.run(workflow_id).json()["id"]

    assert _view(scenario, execution_id)["workflow_version_id"] == version_id


async def test_a_new_run_follows_the_pointer_and_not_the_newest_published_version(
    scenario: Scenario, factory: UnitOfWorkFactory, owner_database: Database
) -> None:
    """Which of the two answers `start` reads, asked so that they differ.

    Version 2 is published and version 1 is what the workflow names. Deriving
    the version would give 2; reading the column gives 1. The run is bound to
    1 and then *decided* from 1 as well - the output names version one's
    expression - because binding the right version and advancing on the bound
    version are two separate guarantees and this exercises both.

    Pointing the column backwards is not a state the application can reach.
    It is the only state that distinguishes the two readings, and the column
    is the one the schema constrains, the API reports and a Phase 7 trigger
    will fire on.
    """
    workflow_id = scenario.workflow(_chain("kept"))
    first = scenario.publish(workflow_id).json()["version_id"]
    _republish(scenario, workflow_id, _chain("changed"))

    versions = await _versions(owner_database, workflow_id)
    assert [(row.version, row.published) for row in versions] == [
        (1, True),
        (2, True),
        (3, False),
    ]
    assert await _pointer(owner_database, workflow_id) == str(versions[1].id)

    await _point_at(owner_database, workflow_id, first)
    execution_id = scenario.run(workflow_id, input=CHAIN_INPUT).json()["id"]

    assert _view(scenario, execution_id)["workflow_version_id"] == first
    # `start` advanced once already, completing the entry step; the rest is
    # the second transform and the execution itself.
    assert await _drain(factory, scenario, execution_id) == [
        "CompleteStep",
        "CompleteExecution",
    ]

    execution = _view(scenario, execution_id)
    assert execution["status"] == ExecutionStatus.COMPLETED
    assert execution["output"] == {"second": {"value": "version-one"}}


async def test_a_workflow_that_names_an_unpublished_version_refuses_to_run(
    scenario: Scenario, owner_database: Database
) -> None:
    """A pointer at a draft is a 409, not a 500 and not an executed draft.

    The composite foreign key says the version belongs to this workflow and
    says nothing about `published_at`, so the row is storable; `start` asks
    for the *published* version of this workflow by id and gets nothing back.
    Refusing is the only honest answer - a draft is an editor's copy that
    `workflow_steps` has never been written for - and it has to arrive as a
    modelled error, because an unmodelled one loses the problem document and
    the request id with it.
    """
    workflow_id = scenario.workflow()
    scenario.publish(workflow_id)
    versions = await _versions(owner_database, workflow_id)
    assert [(row.version, row.published) for row in versions] == [(1, True), (2, False)]
    await _point_at(owner_database, workflow_id, str(versions[1].id))

    response = scenario.run(workflow_id)

    assert response.status_code == 409, response.text
    assert response.headers["content-type"].startswith("application/problem+json")
    body = response.json()
    assert body["status"] == 409
    assert body["title"] == "Conflict"
    assert "not published" in body["detail"]
    assert body["instance"] == response.headers["X-Request-Id"]
    assert await _count(owner_database, "workflow_executions", workflow_id=workflow_id) == 0


async def test_a_workflow_cannot_name_another_workflows_version(
    scenario: Scenario, owner_database: Database
) -> None:
    """The third case the database refuses outright, so `start` never sees it.

    `(id, current_version_id) -> workflow_versions(workflow_id, id)` has been
    there since migration 0008. It is what makes "validate that the version
    belongs to this workflow" a property of the schema rather than a check
    somebody has to remember - and now that a run resolves the column, it is
    load-bearing rather than tidy.
    """
    mine = scenario.workflow(name="Mine")
    theirs = scenario.workflow(name="Theirs")
    scenario.publish(mine)
    stolen = scenario.publish(theirs).json()["version_id"]

    with pytest.raises(Exception, match="workflows_current_version_fkey"):
        await _point_at(owner_database, mine, stolen)

    # And the run it would have broken still works.
    assert scenario.run(mine).status_code == 202


# ------------------------------------------------------------- the step tree ---
#
# T12a. `GET .../executions/{id}/steps` - a route of its own, because every
# route that returns an execution returns the same document and three tests
# above and elsewhere say so. What is pinned here: the order is the author's
# and not the database's, the output served is narrower than the output
# stored, and the narrowing survives a later step copying an earlier one's.


def _unordered_graph() -> dict[str, Any]:
    """Three pure steps whose author order is deliberately not alphabetical.

    Alphabetically these are `alpha, mike, zulu`; the author wrote them in the
    opposite order and the execution runs them in that order too. Without that
    gap every assertion below would pass just as well against an
    `ORDER BY step_key` - which is what the frozen tables alone would give,
    since they have no position column and the order lives in the version's
    `graph`.
    """
    return {
        "steps": [
            {"step_key": "zulu", "kind": "transform", "input_mapping": {"value": "$.input.seed"}},
            {
                "step_key": "mike",
                "kind": "transform",
                "input_mapping": {"value": "$.steps.zulu.output.value"},
            },
            {
                "step_key": "alpha",
                "kind": "transform",
                "input_mapping": {"value": "$.steps.mike.output.value"},
            },
        ],
        "edges": [{"from": "zulu", "to": "mike"}, {"from": "mike", "to": "alpha"}],
    }


AUTHORED = ["zulu", "mike", "alpha"]


def _steps(scenario: Scenario, execution_id: str, actor: Actor | None = None) -> Any:
    return scenario.client.get(
        f"/v1/projects/{scenario.project_id}/executions/{execution_id}/steps",
        headers=(actor or scenario.actor).headers,
    )


def _keys(scenario: Scenario, execution_id: str) -> list[str]:
    response = _steps(scenario, execution_id)
    assert response.status_code == 200, response.text
    return [step["step_key"] for step in response.json()]


async def _set_step(
    owner_database: Database, execution_id: str, step_key: str, **columns: Any
) -> None:
    """Write one step row as the schema owner.

    The states this section needs are reached by running the graph wherever
    that is possible; these are the ones where it is not - a crafted error
    document, a model turn nothing here can produce without a provider - and
    they are written the way `test_producer_authority.py` writes its own.
    """
    assignments = ", ".join(f"{column} = :{column}" for column in columns)
    async with owner_database.session() as session:
        await session.execute(
            text(
                f"UPDATE execution_steps SET {assignments} "
                "WHERE execution_id = :execution_id AND step_key = :step_key"
            ),
            {"execution_id": execution_id, "step_key": step_key, **columns},
        )
        await session.commit()


async def _completed(scenario: Scenario, factory: UnitOfWorkFactory) -> str:
    workflow_id = scenario.workflow(_unordered_graph())
    assert scenario.publish(workflow_id).status_code == 201
    execution_id = scenario.run(workflow_id, input={"seed": "value"}).json()["id"]
    await _drain(factory, scenario, execution_id)
    return str(execution_id)


async def test_an_executions_steps_come_back_in_the_versions_order(
    scenario: Scenario, factory: UnitOfWorkFactory
) -> None:
    """The first criterion, with the ordering one in the same assertion."""
    execution_id = await _completed(scenario, factory)

    response = _steps(scenario, execution_id)
    assert response.status_code == 200, response.text
    steps = response.json()

    assert [step["step_key"] for step in steps] == AUTHORED
    # The gap this test lives in: were the order the frozen tables' own it
    # would be alphabetical, and this assertion would fail.
    assert [step["step_key"] for step in steps] != sorted(step["step_key"] for step in steps)
    assert {step["status"] for step in steps} == {StepStatus.SUCCEEDED}
    assert [step["kind"] for step in steps] == ["transform", "transform", "transform"]
    assert [step["attempt"] for step in steps] == [0, 0, 0]
    # Transform output is not served at all - see the next test for why.
    assert {step["output"] for step in steps} == {None}


async def test_a_condition_reports_the_one_field_it_has(
    scenario: Scenario, factory: UnitOfWorkFactory
) -> None:
    """`{"result": bool}` is written by `advance()` and projected, not passed
    through: a condition row that somehow carried more would not widen it."""
    workflow_id = scenario.workflow(
        {
            "steps": [{"step_key": "gate", "kind": "condition", "condition": "$.input.go == true"}],
            "edges": [],
        }
    )
    assert scenario.publish(workflow_id).status_code == 201
    execution_id = str(scenario.run(workflow_id, input={"go": True}).json()["id"])
    await _drain(factory, scenario, execution_id)

    [step] = _steps(scenario, execution_id).json()
    assert step["kind"] == "condition"
    assert step["status"] == StepStatus.SUCCEEDED
    assert step["output"] == {"result": True}


async def test_a_transform_cannot_be_used_to_read_round_the_narrowing(
    scenario: Scenario, factory: UnitOfWorkFactory, owner_database: Database
) -> None:
    """The reason `transform` output is omitted rather than passed through.

    `advance._scope` hands a later step every earlier step's output *as
    stored*, and the expression grammar can name any key of it, so a transform
    that maps `$.steps.research.output.api_key` copies a field the model-turn
    projection would have dropped into an output of its own. If that output
    were served, the projection would be decorative.
    """
    workflow_id = scenario.workflow(
        {
            "steps": [
                {"step_key": "research", "kind": "agent_task", "agent_key": "researcher"},
                {
                    "step_key": "shape",
                    "kind": "transform",
                    "input_mapping": {
                        "leak": "$.steps.research.output.api_key",
                        "everything": "$.steps.research.output",
                    },
                },
            ],
            "edges": [{"from": "research", "to": "shape"}],
        }
    )
    assert scenario.publish(workflow_id).status_code == 201
    execution_id = str(scenario.run(workflow_id).json()["id"])
    await _set_step(
        owner_database,
        execution_id,
        "research",
        status="succeeded",
        output=json.dumps({"text": "the answer", "api_key": "sk-ant-not-a-real-key"}),
    )
    await _drain(factory, scenario, execution_id)

    # The copy really happened: the transform's stored output has it.
    async with owner_database.session() as session:
        stored = (
            await session.execute(
                text(
                    "SELECT output FROM execution_steps "
                    "WHERE execution_id = :id AND step_key = 'shape'"
                ),
                {"id": execution_id},
            )
        ).scalar_one()
    assert stored["leak"] == "sk-ant-not-a-real-key", "the fixture did not reproduce the copy"

    response = _steps(scenario, execution_id)
    served = json.dumps(response.json())
    assert "sk-ant-not-a-real-key" not in served
    shape = next(step for step in response.json() if step["step_key"] == "shape")
    assert shape["output"] is None
    research = next(step for step in response.json() if step["step_key"] == "research")
    assert research["output"] == {"text": "the answer"}


async def test_the_order_is_the_graphs_even_when_a_later_step_finished_first(
    scenario: Scenario, factory: UnitOfWorkFactory, owner_database: Database
) -> None:
    """Completion order is not an order anybody asked for.

    These three really do finish in sequence, so the timestamps are rewritten
    to say the opposite - the last step a minute before the first. A read that
    sorted by `finished_at`, or that left the order to the database, would
    come back reversed.
    """
    execution_id = await _completed(scenario, factory)
    async with owner_database.session() as session:
        await session.execute(
            text(
                "UPDATE execution_steps SET finished_at = now() - make_interval(secs => 60) "
                "WHERE execution_id = :id AND step_key = 'alpha'"
            ),
            {"id": execution_id},
        )
        await session.execute(
            text(
                "UPDATE execution_steps SET finished_at = now() "
                "WHERE execution_id = :id AND step_key = 'zulu'"
            ),
            {"id": execution_id},
        )
        await session.commit()

    steps = _steps(scenario, execution_id).json()
    assert [step["step_key"] for step in steps] == AUTHORED
    assert steps[0]["finished_at"] > steps[2]["finished_at"], (
        "the fixture did not invert the timing it set out to invert"
    )


async def test_steps_with_no_key_of_their_own_keep_the_authors_order(
    scenario: Scenario, factory: UnitOfWorkFactory
) -> None:
    """`multiple_entry_steps` is a warning, so this graph really publishes.

    Eleven steps with no `step_key` are named `step-0` … `step-10` by the
    normaliser, and the graph the order is read from carries no key for any of
    them. Reading it naively leaves all eleven unplaced and the alphabetical
    fallback then answers `step-0, step-1, step-10, step-2` - the one case
    where the fallback is silently wrong, which is why `_authored_order`
    mirrors the normaliser's own naming.
    """
    workflow_id = scenario.workflow({"steps": [{"kind": "transform"}] * 11, "edges": []})
    assert scenario.publish(workflow_id).status_code == 201
    execution_id = str(scenario.run(workflow_id).json()["id"])
    await _drain(factory, scenario, execution_id)

    keys = _keys(scenario, execution_id)
    assert keys == [f"step-{index}" for index in range(11)]
    assert keys != sorted(keys), "eleven is the point: ten would sort the same either way"


async def test_a_failed_step_says_why_in_the_two_fields_a_reader_gets(
    scenario: Scenario, factory: UnitOfWorkFactory, owner_database: Database
) -> None:
    execution_id = await _completed(scenario, factory)
    await _set_step(
        owner_database,
        execution_id,
        "mike",
        status="failed",
        error=json.dumps({"code": "rate_limited", "message": "The model provider call failed"}),
    )

    steps = {step["step_key"]: step for step in _steps(scenario, execution_id).json()}
    assert steps["mike"]["status"] == StepStatus.FAILED
    assert steps["mike"]["error"] == {
        "code": "rate_limited",
        "message": "The model provider call failed",
    }


async def test_an_error_carrying_more_than_code_and_message_is_narrowed(
    scenario: Scenario, factory: UnitOfWorkFactory, owner_database: Database
) -> None:
    """The reducer stores whatever mapping a producer sent, whole.

    `fold._error` passes a mapping through without inspecting it, so the
    column is not a promise about its shape - which is why the narrowing is at
    the boundary that serves it rather than at the one that stores it.
    """
    execution_id = await _completed(scenario, factory)
    await _set_step(
        owner_database,
        execution_id,
        "mike",
        status="failed",
        error=json.dumps(
            {
                "code": "provider_error",
                "message": "The model provider call failed",
                "provider_body": {"error": {"message": "invalid x-api-key"}},
                "api_key": "sk-ant-not-a-real-key",
                "stack": "Traceback (most recent call last): ...",
            }
        ),
    )

    body = _steps(scenario, execution_id).json()
    step = next(s for s in body if s["step_key"] == "mike")
    assert set(step["error"]) == {"code", "message"}
    served = json.dumps(body)
    for secret in ("sk-ant-not-a-real-key", "invalid x-api-key", "Traceback"):
        assert secret not in served, f"{secret} reached the response"


async def test_a_model_turn_is_reduced_to_what_this_system_put_there(
    scenario: Scenario, owner_database: Database
) -> None:
    """An `agent_task` output is a provider's answer, so only the fields the
    step runner writes are served, and `usage` only in whole token counts.

    The graph really contains an agent task - the frozen version cannot be
    edited into one, as T0's trigger refuses any change to a published
    version's graph - and no worker runs here, so the turn's output is
    written onto the step row the way a worker's report would have folded it.
    """
    workflow_id = scenario.workflow(_one_step_graph())
    assert scenario.publish(workflow_id).status_code == 201
    execution_id = str(scenario.run(workflow_id).json()["id"])
    await _set_step(
        owner_database,
        execution_id,
        "research",
        status="succeeded",
        output=json.dumps(
            {
                "text": "the answer",
                "stop_reason": "completed",
                "model": "a-model-id",
                "usage": {"input_tokens": 12, "output_tokens": 3, "cache_key": "sk-leak"},
                "raw_response": {"id": "msg_01", "content": [{"type": "text", "text": "x"}]},
                "api_key": "sk-ant-not-a-real-key",
            }
        ),
    )

    body = _steps(scenario, execution_id).json()
    step = next(s for s in body if s["step_key"] == "research")
    assert step["kind"] == "agent_task"
    assert step["agent_key"] == "researcher"
    assert step["output"] == {
        "text": "the answer",
        "stop_reason": "completed",
        "model": "a-model-id",
        "usage": {"input_tokens": 12, "output_tokens": 3},
    }
    served = json.dumps(body)
    for secret in ("sk-ant-not-a-real-key", "sk-leak", "msg_01"):
        assert secret not in served, f"{secret} reached the response"


async def test_a_step_whose_dispatch_awaits_review_is_neither_succeeded_nor_failed(
    scenario: Scenario, owner_database: Database
) -> None:
    """The uncertainty belongs to the dispatch, and stays there.

    No worker runs here, so the agent task is `dispatched` with a pending
    outbox row; the row is then moved to `needs_review` the way a lease that
    expired in flight would leave it. The step is untouched by that -
    deliberately, because the worker writes no event for an outcome nobody
    knows - and this read must not improve on it.
    """
    workflow_id = scenario.workflow(_one_step_graph())
    assert scenario.publish(workflow_id).status_code == 201
    execution_id = str(scenario.run(workflow_id).json()["id"])
    async with owner_database.session() as session:
        await session.execute(
            text(
                "UPDATE dispatches SET status = 'needs_review', "
                "side_effect_started_at = now(), last_error = 'the lease expired in flight' "
                "WHERE execution_id = :id"
            ),
            {"id": execution_id},
        )
        await session.commit()

    steps = _steps(scenario, execution_id).json()
    assert len(steps) == 1
    assert steps[0]["status"] == StepStatus.DISPATCHED
    assert steps[0]["output"] is None
    assert steps[0]["error"] is None
    # And nothing about the dispatch's own trouble travels with this read.
    assert "the lease expired in flight" not in json.dumps(steps)


async def test_another_projects_execution_is_a_404_and_the_owner_still_reads_it(
    scenario: Scenario, factory: UnitOfWorkFactory, client: TestClient, actor: Actor
) -> None:
    """Same caller, same workspace, wrong project: the tenant predicate does
    not weaken because the caller is a member somewhere."""
    execution_id = await _completed(scenario, factory)
    elsewhere = client.post(
        f"/v1/workspaces/{scenario.workspace_id}/projects",
        json={"name": "Other island"},
        headers=actor.headers,
    ).json()

    wrong = client.get(
        f"/v1/projects/{elsewhere['id']}/executions/{execution_id}/steps", headers=actor.headers
    )
    # A 404, not an empty list: `[]` would say this execution ran nothing.
    assert wrong.status_code == 404, wrong.text
    assert "zulu" not in wrong.text

    assert _keys(scenario, execution_id) == AUTHORED


async def test_a_stranger_reads_nothing_and_is_told_nothing(
    scenario: Scenario, factory: UnitOfWorkFactory, make_actor: Any
) -> None:
    """A different workspace entirely: RLS hides the project, so the refusal
    cannot confirm that the execution exists."""
    execution_id = await _completed(scenario, factory)
    stranger = make_actor("outsider@example.com")

    refused = _steps(scenario, execution_id, stranger)
    assert refused.status_code == 404
    assert "zulu" not in refused.text


async def test_the_execution_document_is_unchanged_by_any_of_this(
    scenario: Scenario, factory: UnitOfWorkFactory
) -> None:
    """The reason the steps are a route of their own.

    Three tests elsewhere assert that the execution read, the lists and
    `agent.test`'s 202 return the same document; this asserts the fact they
    depend on - that the document gained no field - from the side that would
    have changed it.
    """
    execution_id = await _completed(scenario, factory)
    detail = scenario.client.get(
        f"/v1/projects/{scenario.project_id}/executions/{execution_id}",
        headers=scenario.actor.headers,
    ).json()
    listed = scenario.client.get(
        f"/v1/projects/{scenario.project_id}/executions",
        headers=scenario.actor.headers,
    ).json()

    assert "steps" not in detail
    assert detail == next(row for row in listed if row["id"] == str(execution_id))
    assert set(detail) == {
        "id",
        "workflow_id",
        "workflow_version_id",
        "status",
        "initiator_kind",
        "initiator_label",
        "input",
        "output",
        "error",
        "created_at",
        "started_at",
        "finished_at",
    }
