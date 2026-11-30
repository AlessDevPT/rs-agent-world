"""The managed agent turn loop: its two budgets and its per-turn metrics.

T7a. Every test runs the real worker against a real database and a real
socket, through the real credential decryption and the real guarded client -
the same harness `test_dispatch_worker.py` built, because the question here
is what the loop does in the system rather than what a mock was told to say.

**The loop cannot turn twice in production, and these tests make it anyway.**
Continuation happens on one condition - the model answering `tool_use` - and
nothing in this release offers a model a tool, so a published workflow's step
makes exactly one call. The fake provider is therefore asked to answer
`tool_use`, which is a thing a real provider does only when it was offered a
tool and a thing this fake will do whenever told. That is the honest shape of
the test: the budgets are proved to terminate, and the path they terminate is
one T7b opens. A budget nobody has ever reached is a budget nobody should
assume works.

The clock is injected rather than waited on. A test that proved a
75-second budget by taking 75 seconds is a test that gets skipped, and a
stepping clock also makes the durations in `metric_samples` exact rather
than approximately right.
"""

from __future__ import annotations

import asyncio
import datetime as dt
import uuid
from collections.abc import Callable
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text
from test_dispatch_worker import (
    FakeProvider,
    Scenario,
    _dispatch_row,
    _resolve,
    _states,
    _step_output,
    _store,
    _worker,
)

from agentworld.domain.enums import ExecutionStatus, StepStatus
from agentworld.infra import net
from agentworld.infra.db import Database
from agentworld.repositories.unit_of_work import UnitOfWorkFactory
from agentworld.services import dispatch as dispatch_service
from agentworld.services.credentials import CredentialService
from agentworld.services.dispatch import (
    INPUT_TOKENS_METRIC,
    OUTPUT_TOKENS_METRIC,
    TURN_BUDGET_EXHAUSTED,
    TURN_DURATION_METRIC,
    TURN_WALL_CLOCK_EXHAUSTED,
    DispatchWorker,
    StepRunner,
)
from agentworld.services.executions import ExecutionService
from helpers import Actor

pytestmark = pytest.mark.integration


@pytest.fixture
async def provider() -> Any:
    """The fake provider server, re-exported from the dispatch suite.

    A fixture cannot be imported by name, so the established pattern in this
    directory is to re-enter the upstream generator - see
    `test_provider_interchange.py` and `test_agent_test_execution.py`.
    """
    from test_dispatch_worker import provider as upstream

    async for state in upstream.__wrapped__():  # type: ignore[attr-defined]
        yield state


@pytest.fixture
def scenario(client: TestClient, actor: Actor, provider: FakeProvider) -> Scenario:
    return Scenario(client, actor, provider)


# ------------------------------------------------------------------ helpers ---


def _wants_a_tool(said: str = "I will need to look that up.") -> dict[str, Any]:
    """A Messages-API answer asking for a tool.

    A real provider sends this only when the request offered it a tool, which
    this release never does - see the module docstring. The text block is
    present because a tool-use turn usually has one, and because the loop
    carries it into the next request where a test can read it back.
    """
    return {
        "id": "msg_01",
        "model": "test-model",
        "content": [
            {"type": "text", "text": said},
            {"type": "tool_use", "id": "tu_1", "name": "search", "input": {"q": "fintech"}},
        ],
        "stop_reason": "tool_use",
        "usage": {"input_tokens": 11, "output_tokens": 4},
    }


def _stepping_clock(step: float, *, start: dt.datetime | None = None) -> Callable[[], dt.datetime]:
    """A clock that advances a fixed amount every time it is read.

    Anchored to now by default, so the lease the database just wrote and the
    clock the loop reads describe the same moment - otherwise `leased_until`
    and the budget would be in different decades and the test would prove
    whichever happened to be nearer.
    """
    at = [start or dt.datetime.now(dt.UTC)]

    def read() -> dt.datetime:
        now = at[0]
        at[0] = now + dt.timedelta(seconds=step)
        return now

    return read


def _loop_worker(
    factory: UnitOfWorkFactory,
    provider: FakeProvider,
    *,
    max_turns: int,
    wall_clock_seconds: float,
    clock: Callable[[], dt.datetime] | None = None,
    total_timeout: float = 30.0,
    lease_seconds: int = 120,
) -> DispatchWorker:
    """`test_dispatch_worker._worker`, with the budgets under test.

    Not a parameter added to that helper: every test there wants the
    defaults, and a helper with five budget arguments makes those tests read
    as though the budgets mattered to them.
    """
    runner = StepRunner(
        factory,
        credentials=CredentialService(factory, store=_store()),
        client=net.GuardedClient(provider.policy(total_timeout=total_timeout), resolve=_resolve),
        max_turns=max_turns,
        wall_clock_seconds=wall_clock_seconds,
        now=clock or dispatch_service._utcnow,
    )
    return DispatchWorker(
        factory,
        runner=runner,
        executions=ExecutionService(factory),
        lease_seconds=lease_seconds,
    )


async def _metrics(database: Database, project_id: uuid.UUID) -> list[Any]:
    async with database.session() as session:
        return list(
            (
                await session.execute(
                    text(
                        "SELECT name, value, unit, labels, agent_id FROM metric_samples "
                        " WHERE project_id = :p ORDER BY name, labels->>'turn'"
                    ),
                    {"p": str(project_id)},
                )
            ).all()
        )


async def _token(database: Database, execution_id: uuid.UUID) -> str:
    """The dispatch's idempotency token, which the first turn must send as is."""
    async with database.session() as session:
        return str(
            (
                await session.execute(
                    text("SELECT idempotency_token FROM dispatches WHERE execution_id = :i"),
                    {"i": str(execution_id)},
                )
            ).scalar_one()
        )


async def _event_types(database: Database, project_id: uuid.UUID) -> list[str]:
    async with database.session() as session:
        rows = (
            await session.execute(
                text("SELECT type FROM events WHERE project_id = :p ORDER BY seq"),
                {"p": str(project_id)},
            )
        ).all()
    return [str(row[0]) for row in rows]


# ------------------------------------------- 1. the ordinary step, unchanged ---


async def test_one_turn_still_makes_one_call_and_records_what_it_always_did(
    scenario: Scenario,
    provider: FakeProvider,
    factory: UnitOfWorkFactory,
    owner_database: Database,
) -> None:
    """The regression that matters most: nothing visible changed.

    A model that does not ask for a tool ends the loop on its first turn, so
    this is the path every published workflow takes. Three things are
    asserted because three things could have drifted: the number of calls,
    the idempotency token on the wire, and the step output - which is
    compared as a whole dict, because a workflow may map
    `$.steps.x.output` into the next step's prompt and an extra key would
    change what the next model is asked.

    `tools` is asserted absent as well. It is the reason the loop cannot turn
    twice here, and asserting it keeps that an enforced fact rather than a
    sentence in a docstring.
    """
    execution_id = scenario.run()
    worker = _worker(factory, provider)

    assert await worker.run_once() is not None

    assert len(provider.captured) == 1, "a step that was answered made more than one call"
    sent = provider.captured[0]
    assert "tools" not in sent, "a tool was offered, which T7b has not arrived to execute"
    assert [message["role"] for message in sent["messages"]] == ["user"]

    assert provider.requests[0]["idempotency-key"] == await _token(owner_database, execution_id), (
        "the token a receiver dedupes a retry on changed shape"
    )
    assert await _states(owner_database, execution_id) == (
        ExecutionStatus.COMPLETED.value,
        StepStatus.SUCCEEDED.value,
    )
    assert await _step_output(owner_database, execution_id) == {
        "text": "Four competitors.",
        "stop_reason": "completed",
        "model": "test-model",
        "usage": {"input_tokens": 11, "output_tokens": 4},
    }

    # And the samples are written on *this* path, which is the only one a
    # deployment reaches. Asserted here rather than only in the multi-turn
    # test, because the rollback test below asserts an empty table on the
    # same path and would pass against a worker that never wrote one.
    rows = await _metrics(owner_database, scenario.project_id)
    assert [str(row.name) for row in rows] == [
        TURN_DURATION_METRIC,
        INPUT_TOKENS_METRIC,
        OUTPUT_TOKENS_METRIC,
    ], "ordered by name, so the duration comes first"
    assert {row.labels["turn"] for row in rows} == {"1"}
    duration, tokens_in, tokens_out = rows
    assert (tokens_in.value, tokens_out.value) == (11.0, 4.0)
    assert duration.unit == "seconds" and duration.value >= 0.0


# ------------------------------------------------------- 2. the turn budget ---


async def test_a_model_that_keeps_asking_for_a_tool_stops_at_the_turn_limit(
    scenario: Scenario,
    provider: FakeProvider,
    factory: UnitOfWorkFactory,
    owner_database: Database,
) -> None:
    """`max_turns` terminates the loop, and the refusal really goes back.

    The wall clock is deliberately generous, so the only thing that can end
    this is the turn count: that is what makes the two budgets independent
    rather than two names for one check.

    The second request is read off the wire rather than inferred. It must
    carry three messages - the step's prompt, what the model said, and the
    refusal as a *user* turn - because that is the whole of what "the
    refusal is fed back" can mean when `Message` has nowhere to put a tool
    result.

    **The refusal is the tool gate's since T7b's first slice**, so it names
    the tool the model asked for: nothing granted `search` to this agent, so
    the call was refused before anything could have acted on it.
    `test_tool_gate.py` covers the decision; what matters here is that the
    loop still carries one user turn back per turn and still stops at the
    limit.
    """
    provider.body = _wants_a_tool()
    execution_id = scenario.run()
    worker = _loop_worker(factory, provider, max_turns=3, wall_clock_seconds=60.0)

    assert await worker.run_once() is not None

    assert len(provider.captured) == 3, "the turn limit did not bound the loop"
    second = provider.captured[1]
    assert [message["role"] for message in second["messages"]] == ["user", "assistant", "user"]
    assert second["messages"][1]["content"] == "I will need to look that up."
    refusal = second["messages"][2]["content"]
    assert refusal.startswith(dispatch_service.TOOL_CALL_NOT_PERFORMED)
    assert "search" in refusal

    # Three different idempotency keys, because three different requests.
    keys = [sent["idempotency-key"] for sent in provider.requests]
    assert len(set(keys)) == 3, f"turns shared an idempotency key: {keys}"
    assert keys[1] == f"{keys[0]}:2" and keys[2] == f"{keys[0]}:3"

    row = await _dispatch_row(owner_database, execution_id)
    assert row.last_error_code == TURN_BUDGET_EXHAUSTED
    assert await _states(owner_database, execution_id) == (
        ExecutionStatus.FAILED.value,
        StepStatus.FAILED.value,
    )

    output = await _step_output(owner_database, execution_id)
    assert output["turns"] == 3
    assert output["usage"] == {"input_tokens": 33, "output_tokens": 12}
    assert [entry["turn"] for entry in output["turn_usage"]] == [1, 2, 3]
    assert "text" not in output, "a half-finished conversation was recorded as an answer"


async def test_the_turn_limit_is_not_retried(
    scenario: Scenario,
    provider: FakeProvider,
    factory: UnitOfWorkFactory,
    owner_database: Database,
) -> None:
    """A budget is not a transient failure.

    The next attempt would get the same budget, the same prompt and the same
    model, so it would spend the same tokens to stop in the same place. The
    row settles `failed` rather than going back to `pending` with a backoff,
    which is what `claim_count` against `max_attempts` would otherwise do.
    """
    provider.body = _wants_a_tool()
    scenario.run()
    worker = _loop_worker(factory, provider, max_turns=2, wall_clock_seconds=60.0)

    await worker.run_once()
    assert await worker.run_once() is None, "the exhausted dispatch was claimed again"


# -------------------------------------------------------- 3. the wall clock ---


async def test_the_wall_clock_ends_the_loop_with_turns_left_to_spend(
    scenario: Scenario,
    provider: FakeProvider,
    factory: UnitOfWorkFactory,
    owner_database: Database,
) -> None:
    """Time terminates the loop on its own, and says so in its own code.

    Ten turns are allowed and one is taken, so nothing about `max_turns` is
    doing the work here. The clock steps half a second per read against a
    one-second budget: the first turn always happens - a budget that could
    refuse it would turn a slow claim into a step that spent nothing - and
    the check before the second finds the budget gone.
    """
    provider.body = _wants_a_tool()
    execution_id = scenario.run()
    worker = _loop_worker(
        factory,
        provider,
        max_turns=10,
        wall_clock_seconds=1.0,
        clock=_stepping_clock(0.5),
    )

    assert await worker.run_once() is not None

    assert len(provider.captured) == 1, "the wall clock did not stop the loop"
    row = await _dispatch_row(owner_database, execution_id)
    assert row.last_error_code == TURN_WALL_CLOCK_EXHAUSTED
    assert await _states(owner_database, execution_id) == (
        ExecutionStatus.FAILED.value,
        StepStatus.FAILED.value,
    )

    output = await _step_output(owner_database, execution_id)
    assert output["turns"] == 1
    assert output["turn_usage"][0]["seconds"] == 0.5, "the injected clock was not the one read"


async def test_the_lease_bounds_the_loop_even_when_the_budget_would_not(
    scenario: Scenario,
    provider: FakeProvider,
    factory: UnitOfWorkFactory,
    owner_database: Database,
) -> None:
    """The second half of the wall clock: `claimed.leased_until`.

    A 60-second budget and ten turns could not stop this on their own. A
    40-second lease can: one call plus the reporting margin is 45 seconds,
    which is already more lease than there is, so the loop takes its one
    turn and stops rather than starting a second it could not report inside
    the lease.

    This is the bound that makes the budget true for a deployment that
    configures `worker_lease_seconds` below the default - where a constant
    checked only at construction would have said nothing.
    """
    provider.body = _wants_a_tool()
    execution_id = scenario.run()
    worker = _loop_worker(
        factory,
        provider,
        max_turns=10,
        wall_clock_seconds=60.0,
        lease_seconds=40,
    )

    assert await worker.run_once() is not None

    assert len(provider.captured) == 1, "the lease did not bound the loop"
    row = await _dispatch_row(owner_database, execution_id)
    assert row.last_error_code == TURN_WALL_CLOCK_EXHAUSTED


async def test_a_call_that_never_answers_is_cut_off_by_the_loops_own_deadline(
    scenario: Scenario,
    provider: FakeProvider,
    factory: UnitOfWorkFactory,
    owner_database: Database,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The bound the budget arithmetic assumes, isolated from httpx.

    `EgressPolicy.total_timeout_seconds` reaches httpx as a *per-phase*
    timeout, so a response that keeps trickling resets it and no single call
    is bounded by it. The loop therefore imposes the same number itself, and
    this test proves that rather than the transport's: the provider is
    replaced by a stub that never returns and never touches a socket, so the
    only thing that can end the call is `asyncio.timeout`.

    The outcome is the one the adapter would have produced for a read
    timeout, because the facts are identical - the request was sent and
    nothing came back. So: `needs_review`, `timeout`, and **no step event**,
    since writing `succeeded` or `failed` would be a guess recorded as a
    fact.
    """

    class NeverAnswers:
        slug = "anthropic"

        async def complete(self, _request: Any) -> Any:
            await asyncio.sleep(3600)
            raise AssertionError("unreachable")

    monkeypatch.setattr(
        dispatch_service, "build_provider", lambda *_args, **_kwargs: NeverAnswers()
    )

    execution_id = scenario.run()
    worker = _loop_worker(
        factory, provider, max_turns=4, wall_clock_seconds=60.0, total_timeout=0.2
    )

    assert await worker.run_once() is not None

    row = await _dispatch_row(owner_database, execution_id)
    assert row.status == "needs_review"
    assert row.last_error_code == "timeout"
    assert row.side_effect_started_at is not None, "the in-flight marker was not written"

    logged = await _event_types(owner_database, scenario.project_id)
    assert "workflow.step_succeeded" not in logged
    assert "workflow.step_failed" not in logged
    assert await _metrics(owner_database, scenario.project_id) == [], (
        "a turn that never returned was costed"
    )


# ------------------------------------------------------------- 4. the metrics ---


async def test_each_turn_leaves_its_tokens_and_its_duration_in_metric_samples(
    scenario: Scenario,
    provider: FakeProvider,
    factory: UnitOfWorkFactory,
    owner_database: Database,
) -> None:
    """Three rows a turn, through `append_metrics` and not through an event.

    The last assertion is the one that earns the criterion's amendment: the
    project's event log contains no `metric.recorded` row, and
    `metric_samples` is full anyway. The criterion asked for the opposite
    arrangement, and `metric` is not a namespace `fold` dispatches on, so
    the event it named could only ever have appended a row to `events`.
    """
    provider.body = _wants_a_tool()
    scenario.run()
    worker = _loop_worker(
        factory,
        provider,
        max_turns=2,
        wall_clock_seconds=60.0,
        clock=_stepping_clock(0.25),
    )

    await worker.run_once()

    rows = await _metrics(owner_database, scenario.project_id)
    assert len(rows) == 6, f"expected three samples a turn over two turns, got {len(rows)}"

    by_name: dict[str, list[Any]] = {}
    for row in rows:
        by_name.setdefault(str(row.name), []).append(row)

    assert sorted(by_name) == sorted(
        [INPUT_TOKENS_METRIC, OUTPUT_TOKENS_METRIC, TURN_DURATION_METRIC]
    )
    assert [row.value for row in by_name[INPUT_TOKENS_METRIC]] == [11.0, 11.0]
    assert [row.value for row in by_name[OUTPUT_TOKENS_METRIC]] == [4.0, 4.0]
    assert [row.value for row in by_name[TURN_DURATION_METRIC]] == [0.25, 0.25]
    assert {row.unit for row in by_name[TURN_DURATION_METRIC]} == {"seconds"}
    assert {row.unit for row in by_name[INPUT_TOKENS_METRIC]} == {"tokens"}

    # The labels a cost query groups by, and the agent as a column rather
    # than a label - the same shape ingest writes, so a reader joining on
    # `agent_id` does not have to know who wrote the row.
    first = by_name[INPUT_TOKENS_METRIC][0]
    assert first.labels == {"provider": "anthropic", "model": "test-model", "turn": "1"}
    assert str(first.agent_id) == str(scenario.agent["id"])
    assert [row.labels["turn"] for row in by_name[TURN_DURATION_METRIC]] == ["1", "2"]

    logged = await _event_types(owner_database, scenario.project_id)
    assert "metric.recorded" not in logged, "a metric event was emitted and folds into nothing"
    assert "workflow.step_failed" in logged, "the samples outlived their step event"


async def test_the_metrics_and_the_step_event_commit_together(
    scenario: Scenario,
    provider: FakeProvider,
    factory: UnitOfWorkFactory,
    owner_database: Database,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """One transaction, proved by breaking the half that runs second.

    The metric rows are really inserted and then the step event's append is
    made to raise, so this is a rollback rather than a write that never
    happened: if the two were separate transactions, the samples would
    survive and a cost table would carry rows for a step whose outcome does
    not exist.

    The dispatch is still `leased` afterwards, which is the same transaction
    again - the settle is in it too.
    """

    async def explode(*_: Any, **__: Any) -> None:
        raise RuntimeError("the step event could not be appended")

    monkeypatch.setattr(dispatch_service, "_report_step", explode)

    execution_id = scenario.run()
    worker = _worker(factory, provider)

    with pytest.raises(RuntimeError, match="could not be appended"):
        await worker.run_once()

    assert await _metrics(owner_database, scenario.project_id) == []
    assert "workflow.step_succeeded" not in await _event_types(owner_database, scenario.project_id)
    row = await _dispatch_row(owner_database, execution_id)
    assert row.status == "leased", "the settle survived a transaction that rolled back"
