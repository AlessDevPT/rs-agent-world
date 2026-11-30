"""The tool-call gate against a real database: the re-read and the refusals.

T7b's first slice. `tests/unit/test_tool_authorization.py` proves the
decision; this proves the half a pure test cannot - that the grants are
really read again at the moment of asking, in the dispatch's own tenant
scope, through the real repository under row-level security.

**Why the re-read is the point.** A grant is a `connections` row somebody may
disable, re-point or delete while a step is in flight, and a turn loop may
ask several times under one lease. A decision taken when the tools were
discovered is evidence about a row as it was. So the tests below ask, change
the row, and ask again.

**Nothing here executes a tool, because nothing in this release can**, and
nothing here simulates one either. A draft of this suite drove a
`run_if_authorized(operation=...)` helper with a closure that recorded being
called; both the helper and those two tests were removed on review, because
the only thing they could prove was the branch order of four lines, under a
name that read like a guarantee about real tools. What is left is the
decision and the places it is really taken.
"""

from __future__ import annotations

import json
import uuid
from dataclasses import replace
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text
from test_dispatch_worker import FakeProvider, Scenario
from test_turn_loop import _loop_worker, _wants_a_tool

from agentworld.domain.enums import SideEffect
from agentworld.domain.orchestration.tool_authorization import ToolRefusal
from agentworld.infra.db import Database
from agentworld.repositories.base import TenantScope
from agentworld.repositories.dispatches import ClaimedDispatch
from agentworld.repositories.unit_of_work import UnitOfWorkFactory
from agentworld.services.dispatch import TOOL_CALL_NOT_PERFORMED
from agentworld.services.tool_gate import (
    MAX_TOOL_CALLS_PER_TURN,
    TOOL_REFUSED_ACTION,
    ToolGate,
)
from helpers import Actor

pytestmark = pytest.mark.integration

#: The tool the fake provider asks for in `_wants_a_tool`.
TOOL = "search"


@pytest.fixture
async def provider() -> Any:
    """The fake provider server, re-exported from the dispatch suite."""
    from test_dispatch_worker import provider as upstream

    async for state in upstream.__wrapped__():  # type: ignore[attr-defined]
        yield state


@pytest.fixture
def scenario(client: TestClient, actor: Actor, provider: FakeProvider) -> Scenario:
    return Scenario(client, actor, provider)


# ------------------------------------------------------------------ helpers ---


def _grant(
    scenario: Scenario,
    *,
    tool_name: str = TOOL,
    side_effect: str | None = "read",
    requires_approval: bool = False,
    enabled: bool = True,
) -> dict[str, Any]:
    """A tool grant for the scenario's agent, created through the API.

    Through the API rather than by insert, so the grant exists the way a
    deployment's does - including the elevation rule, which makes granting a
    consequential tool an admin action and which the scenario's owner
    satisfies.
    """
    config: dict[str, Any] = {"tool_name": tool_name}
    if side_effect is not None:
        config["side_effect"] = side_effect
    created = scenario.client.post(
        f"/v1/projects/{scenario.project_id}/connections",
        json={
            "kind": "grant_tool",
            "source_kind": "agent",
            "source_id": scenario.agent["id"],
            "target_kind": "tool",
            "target_id": str(uuid.uuid4()),
            "config": config,
            "requires_approval": requires_approval,
            "enabled": enabled,
        },
        headers=scenario.actor.headers,
    )
    assert created.status_code == 201, created.text
    result: dict[str, Any] = created.json()
    return result


def _second_agent(scenario: Scenario) -> str:
    """Another managed agent in the same project, holding its own grants."""
    created = scenario.client.post(
        f"/v1/projects/{scenario.project_id}/agents",
        json={
            "display_name": "Mailer",
            "agent_key": "mailer",
            "interaction_mode": "managed",
        },
        headers=scenario.actor.headers,
    )
    assert created.status_code == 201, created.text
    agent_id: str = created.json()["id"]
    return agent_id


def _grant_to(scenario: Scenario, agent_id: str, *, side_effect: str) -> None:
    created = scenario.client.post(
        f"/v1/projects/{scenario.project_id}/connections",
        json={
            "kind": "grant_tool",
            "source_kind": "agent",
            "source_id": agent_id,
            "target_kind": "tool",
            "target_id": str(uuid.uuid4()),
            "config": {"tool_name": TOOL, "side_effect": side_effect},
        },
        headers=scenario.actor.headers,
    )
    assert created.status_code == 201, created.text


async def _claimed(factory: UnitOfWorkFactory, scenario: Scenario) -> ClaimedDispatch:
    """A real claimed dispatch for the scenario's one step.

    Claimed rather than constructed: the gate reads `workspace_id`,
    `project_id` and `side_effect_class` off it, and the whole question this
    slice asks is what the *real* classification of a managed turn permits.
    """
    async with factory.begin(visible_workspaces={scenario.workspace_id}) as work:
        claimed = await work.dispatch_claims(TenantScope(scenario.workspace_id)).claim(
            worker="gate-test", lease_seconds=120
        )
    assert claimed is not None, "the scenario's run should have left a pending dispatch"
    return claimed


async def _refusals(owner_database: Database) -> list[Any]:
    async with owner_database.session() as session:
        rows = await session.execute(
            text(
                "SELECT actor_type, resource_type, resource_id, metadata "
                "FROM audit_log WHERE action = :action ORDER BY id"
            ),
            {"action": TOOL_REFUSED_ACTION},
        )
        return list(rows.all())


async def _foreign_grant(
    owner_database: Database,
    *,
    workspace_id: uuid.UUID,
    project_id: uuid.UUID,
    agent_id: uuid.UUID,
) -> None:
    """A grant row in another tenant naming this agent, inserted directly.

    By insert because the API cannot produce it: `source_id` is checked
    against nothing - `connections` is polymorphic and carries no foreign key
    to `agents` - so a row in project B can name an agent in project A, and
    the only thing standing between that row and an authorization is the
    scope the gate reads in.
    """
    async with owner_database.session() as session:
        await session.execute(
            text(
                "INSERT INTO connections (workspace_id, project_id, kind, source_kind, "
                "source_id, target_kind, target_id, config, requires_approval, enabled) "
                "VALUES (:w, :p, 'grant_tool', 'agent', :a, 'tool', :t, "
                "CAST(:c AS jsonb), false, true)"
            ),
            {
                "w": str(workspace_id),
                "p": str(project_id),
                "a": str(agent_id),
                "t": str(uuid.uuid4()),
                "c": json.dumps({"tool_name": TOOL, "side_effect": "read"}),
            },
        )
        await session.commit()


def _project(scenario: Scenario, *, workspace_id: str, name: str) -> uuid.UUID:
    created = scenario.client.post(
        f"/v1/workspaces/{workspace_id}/projects",
        json={"name": name},
        headers=scenario.actor.headers,
    )
    assert created.status_code == 201, created.text
    return uuid.UUID(str(created.json()["id"]))


# ------------------------------------------------------------ 1. the one yes ---


async def test_an_enabled_read_grant_is_authorized_and_not_audited(
    scenario: Scenario,
    factory: UnitOfWorkFactory,
    owner_database: Database,
) -> None:
    """The shape that passes, read through the real repository.

    No audit row: nothing was refused and nothing happened either, so there
    is nothing for an operator to read. The refusals are what this log is
    for.
    """
    grant = _grant(scenario)
    scenario.run()
    claimed = await _claimed(factory, scenario)

    decision = await ToolGate(factory).decide(
        claimed, agent_id=uuid.UUID(str(scenario.agent["id"])), tool_name=TOOL
    )

    assert decision.allowed
    assert decision.effect is SideEffect.READ
    assert decision.connection_id == uuid.UUID(str(grant["id"]))
    assert claimed.side_effect_class is SideEffect.READ, "a managed turn is still READ"
    assert await _refusals(owner_database) == []


# -------------------------------------------------- 2. the hole being closed ---


async def test_a_consequential_grant_is_refused_through_the_read_dispatch(
    scenario: Scenario,
    factory: UnitOfWorkFactory,
    owner_database: Database,
) -> None:
    """The reason this slice exists, end to end.

    The grant is real, the agent holds it, the dispatch is classified `READ`
    because `advance()` classifies every managed turn that way - and before
    this gate nothing between those two facts would have stopped the call.
    """
    grant = _grant(scenario, side_effect="consequential")
    scenario.run()
    claimed = await _claimed(factory, scenario)

    decision = await ToolGate(factory).decide(
        claimed, agent_id=uuid.UUID(str(scenario.agent["id"])), tool_name=TOOL
    )

    assert not decision.allowed
    assert decision.refusal is ToolRefusal.EFFECT_NOT_EXECUTABLE
    assert decision.effect is SideEffect.CONSEQUENTIAL

    rows = await _refusals(owner_database)
    assert len(rows) == 1, "a refused consequential call must leave a record"
    actor_type, resource_type, resource_id, metadata = rows[0]
    assert (actor_type, resource_type) == ("system", "dispatch")
    assert resource_id == claimed.id
    assert metadata["refusal"] == ToolRefusal.EFFECT_NOT_EXECUTABLE.value
    assert metadata["tool"] == TOOL
    assert metadata["effect"] == SideEffect.CONSEQUENTIAL.value
    assert metadata["dispatch_class"] == SideEffect.READ.value
    assert metadata["connection_id"] == grant["id"]
    assert metadata["step_key"] == claimed.step_key


async def test_an_approval_required_grant_is_refused(
    scenario: Scenario,
    factory: UnitOfWorkFactory,
) -> None:
    """`connections.requires_approval` decides something for the first time.

    The column has been settable since migration 0007 and read by no gate at
    all. There is no approval workflow, so the only honest reading is a
    refusal - treating the flag as decorative would mean a member could gate
    a grant and have it ignored.
    """
    _grant(scenario, requires_approval=True)
    scenario.run()
    claimed = await _claimed(factory, scenario)

    decision = await ToolGate(factory).decide(
        claimed, agent_id=uuid.UUID(str(scenario.agent["id"])), tool_name=TOOL
    )

    assert decision.refusal is ToolRefusal.APPROVAL_REQUIRED


# ----------------------------------------------------------- 3. the re-read ---


async def test_disabling_the_grant_between_asks_is_seen_by_the_recheck(
    scenario: Scenario,
    factory: UnitOfWorkFactory,
) -> None:
    """The execution-time recheck, which is the whole reason this is a service.

    The first ask stands in for discovery - whatever read the tools to offer
    them - and the second for the moment of use. Between them the grant is
    switched off through the API, exactly as an operator would, and the
    second answer has to change.
    """
    grant = _grant(scenario)
    scenario.run()
    claimed = await _claimed(factory, scenario)
    gate = ToolGate(factory)
    agent_id = uuid.UUID(str(scenario.agent["id"]))

    discovered = await gate.decide(claimed, agent_id=agent_id, tool_name=TOOL)
    assert discovered.allowed, "the grant must start out usable"

    switched_off = scenario.client.patch(
        f"/v1/projects/{scenario.project_id}/connections/{grant['id']}",
        json={"enabled": False},
        headers=scenario.actor.headers,
    )
    assert switched_off.status_code == 200, switched_off.text

    assert (await gate.decide(claimed, agent_id=agent_id, tool_name=TOOL)).refusal is (
        ToolRefusal.GRANT_DISABLED
    )


async def test_revoking_the_grant_between_asks_is_seen_by_the_recheck(
    scenario: Scenario,
    factory: UnitOfWorkFactory,
) -> None:
    """The same again with the row gone rather than disabled.

    A different refusal, deliberately: there is nothing left to describe, so
    the answer is the one the model's invented tool names also get.
    """
    grant = _grant(scenario)
    scenario.run()
    claimed = await _claimed(factory, scenario)
    gate = ToolGate(factory)
    agent_id = uuid.UUID(str(scenario.agent["id"]))

    assert (await gate.decide(claimed, agent_id=agent_id, tool_name=TOOL)).allowed

    revoked = scenario.client.delete(
        f"/v1/projects/{scenario.project_id}/connections/{grant['id']}",
        headers=scenario.actor.headers,
    )
    assert revoked.status_code == 204, revoked.text

    assert (await gate.decide(claimed, agent_id=agent_id, tool_name=TOOL)).refusal is (
        ToolRefusal.NOT_GRANTED
    )


async def test_re_classing_the_grant_between_asks_is_seen_by_the_recheck(
    scenario: Scenario,
    factory: UnitOfWorkFactory,
) -> None:
    """The case a cached decision would get wrong without anyone noticing.

    The grant is not withdrawn - it is *re-classed*, from `read` to
    `consequential`, which is a `config` edit the API allows. A gate that
    trusted what it read at discovery would execute a consequential tool
    through a dispatch classified `READ`.
    """
    grant = _grant(scenario)
    scenario.run()
    claimed = await _claimed(factory, scenario)
    gate = ToolGate(factory)
    agent_id = uuid.UUID(str(scenario.agent["id"]))

    assert (await gate.decide(claimed, agent_id=agent_id, tool_name=TOOL)).allowed

    re_classed = scenario.client.patch(
        f"/v1/projects/{scenario.project_id}/connections/{grant['id']}",
        json={"config": {"tool_name": TOOL, "side_effect": "consequential"}},
        headers=scenario.actor.headers,
    )
    assert re_classed.status_code == 200, re_classed.text

    decision = await gate.decide(claimed, agent_id=agent_id, tool_name=TOOL)
    assert decision.refusal is ToolRefusal.EFFECT_NOT_EXECUTABLE
    assert decision.effect is SideEffect.CONSEQUENTIAL


# ------------------------------------------------------------- 4. the tenancy ---


async def test_a_grant_in_another_project_is_invisible_to_the_gate(
    scenario: Scenario,
    factory: UnitOfWorkFactory,
    owner_database: Database,
) -> None:
    """One workspace, two projects, one agent id in a row that is not its own.

    `connections.source_id` has no foreign key - the table is polymorphic -
    so this row is storable, and what refuses it is the project the gate
    reads in rather than anything about the row.
    """
    agent_id = uuid.UUID(str(scenario.agent["id"]))
    elsewhere = _project(scenario, workspace_id=str(scenario.workspace["id"]), name="Elsewhere")
    await _foreign_grant(
        owner_database,
        workspace_id=scenario.workspace_id,
        project_id=elsewhere,
        agent_id=agent_id,
    )
    scenario.run()
    claimed = await _claimed(factory, scenario)
    gate = ToolGate(factory)

    decision = await gate.decide(claimed, agent_id=agent_id, tool_name=TOOL)

    assert decision.refusal is ToolRefusal.NOT_GRANTED

    # The positive control. Without it this test would also pass against a
    # row that was never stored, or stored malformed - `NOT_GRANTED` is what
    # both look like. Asked again as a dispatch belonging to that project,
    # the same row authorizes.
    assert (
        await gate.decide(replace(claimed, project_id=elsewhere), agent_id=agent_id, tool_name=TOOL)
    ).allowed, "the row is real and usable in its own project"


async def test_a_grant_in_another_workspace_is_invisible_to_the_gate(
    scenario: Scenario,
    factory: UnitOfWorkFactory,
    owner_database: Database,
) -> None:
    """And across tenants.

    What excludes it here is the project filter, the same as above - the
    workspace is a second answer rather than the one this test demonstrates,
    since a row in another workspace is also in another project. Row-level
    security is asserted on its own terms in `test_tenant_pairs.py`.
    """
    agent_id = uuid.UUID(str(scenario.agent["id"]))
    other = scenario.client.post(
        "/v1/workspaces", json={"name": "Another tenant"}, headers=scenario.actor.headers
    )
    assert other.status_code == 201, other.text
    other_workspace = uuid.UUID(str(other.json()["id"]))
    other_project = _project(scenario, workspace_id=str(other_workspace), name="Theirs")
    await _foreign_grant(
        owner_database,
        workspace_id=other_workspace,
        project_id=other_project,
        agent_id=agent_id,
    )
    scenario.run()
    claimed = await _claimed(factory, scenario)
    gate = ToolGate(factory)

    decision = await gate.decide(claimed, agent_id=agent_id, tool_name=TOOL)

    assert decision.refusal is ToolRefusal.NOT_GRANTED

    # The positive control again: the row is real, and a dispatch in that
    # tenant can use it.
    assert (
        await gate.decide(
            replace(claimed, workspace_id=other_workspace, project_id=other_project),
            agent_id=agent_id,
            tool_name=TOOL,
        )
    ).allowed, "the row is real and usable in its own tenant"


async def test_another_agents_consequential_grant_refuses_this_ones_read_grant(
    scenario: Scenario,
    factory: UnitOfWorkFactory,
) -> None:
    """A tool is its name until tools have a table, so a class is project-wide.

    Both grants are real and created through the API: this agent holds
    `search` as `read`, another agent in the same project holds the same name
    as `consequential`. `ConnectionRepository.tool_effects` - which
    `advance()` and `validate()` classify from - calls that name
    consequential, and the gate has to agree. Otherwise the cheaper label
    wins and a `read` grant, which a `member` may create, becomes a way to
    reach a consequential tool.
    """
    _grant(scenario, side_effect="read")
    _grant_to(scenario, _second_agent(scenario), side_effect="consequential")
    scenario.run()
    claimed = await _claimed(factory, scenario)

    decision = await ToolGate(factory).decide(
        claimed, agent_id=uuid.UUID(str(scenario.agent["id"])), tool_name=TOOL
    )

    assert not decision.allowed
    assert decision.refusal is ToolRefusal.EFFECT_NOT_EXECUTABLE
    assert decision.effect is SideEffect.CONSEQUENTIAL


async def test_a_turn_cannot_ask_for_more_calls_than_the_gate_will_decide(
    scenario: Scenario,
    factory: UnitOfWorkFactory,
    owner_database: Database,
) -> None:
    """The fan-out bound, which is about this process rather than about trust.

    A `tool_use` answer may carry any number of blocks, the number is the
    model's to choose, and every decision is a transaction while every
    refusal is a row in an append-only table. Past the bound the calls are
    refused without a read - and without a row, which is the point of the
    bound.
    """
    scenario.run()
    claimed = await _claimed(factory, scenario)
    asked = MAX_TOOL_CALLS_PER_TURN + 4

    decisions = await ToolGate(factory).decide_all(
        claimed,
        agent_id=uuid.UUID(str(scenario.agent["id"])),
        tool_names=[TOOL] * asked,
    )

    assert len(decisions) == asked
    assert not any(decision.allowed for decision in decisions)
    assert [decision.refusal for decision in decisions[MAX_TOOL_CALLS_PER_TURN:]] == (
        [ToolRefusal.TOO_MANY_CALLS] * 4
    )
    assert len(await _refusals(owner_database)) == MAX_TOOL_CALLS_PER_TURN


# ------------------------------------------------- 5. one map, both readers ---


async def test_one_name_with_two_classes_is_the_stricter_one_project_wide(
    scenario: Scenario,
    factory: UnitOfWorkFactory,
) -> None:
    """`tool_effects` read directly, because the gate now depends on it.

    Two grants, one name, two classes, two agents: the map has to say
    `consequential`. That is what `advance()` and `validate()` classify from,
    and since this slice it is also the bound the gate may raise a call to -
    so a disagreement here would be a tool that is consequential at one
    boundary and `read` at another.

    The third grant is disabled and says `consequential` too, which is not
    padding: this map has no `enabled` filter, so switching a grant off does
    not make a tool safer. Asserted here rather than left to the docstring.
    """
    _grant(scenario, side_effect="read")
    _grant_to(scenario, _second_agent(scenario), side_effect="consequential")
    _grant(scenario, tool_name="other", side_effect="consequential", enabled=False)

    async with factory.begin(visible_workspaces={scenario.workspace_id}) as work:
        effects = await work.connections(
            TenantScope(scenario.workspace_id, scenario.project_id)
        ).tool_effects()

    assert effects[TOOL] is SideEffect.CONSEQUENTIAL
    assert effects["other"] is SideEffect.CONSEQUENTIAL, (
        "a disabled grant still classifies its tool"
    )


# ---------------------------------------------------------- 6. through the loop ---


async def test_the_loop_refuses_a_tool_nobody_granted_and_tells_the_model(
    scenario: Scenario,
    provider: FakeProvider,
    factory: UnitOfWorkFactory,
    owner_database: Database,
) -> None:
    """The gate where it actually sits: inside the turn loop, before anything
    could act on the request.

    The message that goes back names the tool and not the rule. Which clause
    refused is in the log line and the `audit_log` row, because a model told
    that a grant exists but is disabled has been handed a way to probe a
    configuration it cannot see.
    """
    provider.body = _wants_a_tool()
    scenario.run()
    worker = _loop_worker(factory, provider, max_turns=2, wall_clock_seconds=60.0)

    assert await worker.run_once() is not None

    assert len(provider.captured) == 2, "the loop should have taken both its turns"
    fed_back = provider.captured[1]["messages"][2]
    assert fed_back["role"] == "user"
    assert fed_back["content"].startswith(TOOL_CALL_NOT_PERFORMED)
    assert TOOL in fed_back["content"]
    assert "grant" not in fed_back["content"] and "authoriz" not in fed_back["content"]

    rows = await _refusals(owner_database)
    assert [row[3]["refusal"] for row in rows] == [ToolRefusal.NOT_GRANTED.value] * 2, (
        "one record per refused call, both turns"
    )


async def test_an_authorized_call_reads_exactly_like_a_refused_one(
    scenario: Scenario,
    provider: FakeProvider,
    factory: UnitOfWorkFactory,
    owner_database: Database,
) -> None:
    """The model cannot tell the two apart, and that is deliberate.

    This agent really does hold `search`, and nothing in this release can
    execute it, so nothing happens - the same outcome as a refusal and the
    same sentence. Two sentences would have told the model more and would
    also have been an oracle: ask for a name, read which one comes back,
    learn whether a grant exists.

    The difference is recorded where an operator reads it rather than where
    the model does: an authorized call leaves **no** refusal row, which is
    what this asserts.
    """
    _grant(scenario)
    provider.body = _wants_a_tool()
    scenario.run()
    worker = _loop_worker(factory, provider, max_turns=2, wall_clock_seconds=60.0)

    assert await worker.run_once() is not None

    fed_back = provider.captured[1]["messages"][2]["content"]
    assert fed_back.startswith(TOOL_CALL_NOT_PERFORMED)
    assert TOOL in fed_back
    assert await _refusals(owner_database) == [], "nothing was refused, so nothing is recorded"
