"""The turn loop's budgets, and the two beliefs they rest on.

The loop itself is tested against a real worker, a real database and a real
socket in `tests/integration/test_turn_loop.py`. What is here is the
arithmetic and the two claims the arithmetic would be worthless without:

1. **One call is really bounded**, so that "wall clock + one call + margin"
   is a real quantity rather than an optimistic one.
2. **A metric event reaches nothing**, so that writing through
   `TelemetryRepository.append_metrics` is the only way these numbers can
   get into `metric_samples` - which is why T7a's second criterion had to be
   amended rather than implemented as written.

Both are cheap to assert and expensive to be wrong about: the first decides
whether a step can outlive its lease, and the second was stated as fact in a
ledger from the day T7a's criteria were written until the day they were met.
"""

from __future__ import annotations

import datetime as dt
from types import SimpleNamespace
from typing import Any
from uuid import UUID

import pytest

from agentworld.domain.protocol import PROTOCOL_VERSION, parse_envelope
from agentworld.domain.reducers import fold
from agentworld.infra import net
from agentworld.infra.providers import StopReason
from agentworld.services.dispatch import (
    DEFAULT_LEASE_SECONDS,
    DEFAULT_MAX_TURNS,
    INPUT_TOKENS_METRIC,
    OUTPUT_TOKENS_METRIC,
    TURN_DURATION_METRIC,
    TURN_REPORT_MARGIN_SECONDS,
    StepRunner,
    _exhausted,
    _output,
    _Turn,
    _turn_token,
    _usage,
    wall_clock_for,
)

AT = dt.datetime(2026, 11, 29, 9, 30, tzinfo=dt.UTC)


def _runner(*, policy: net.EgressPolicy | None = None, **budget: Any) -> StepRunner:
    """A runner with nothing behind it but the numbers under test.

    The factory and the credential service are never touched by the
    constructor, and the client is reached only for `policy`, so a stub is
    honest here rather than lazy: a real `GuardedClient` would open a
    connection pool to assert a subtraction.
    """
    client = SimpleNamespace(policy=policy or net.EgressPolicy())
    return StepRunner(
        SimpleNamespace(),  # type: ignore[arg-type]
        credentials=SimpleNamespace(),  # type: ignore[arg-type]
        client=client,  # type: ignore[arg-type]
        **budget,
    )


# --------------------------------------------------------------- the budget ---


def test_the_default_budget_leaves_a_whole_call_and_the_report_inside_the_lease() -> None:
    """The inequality, with the numbers a deployment actually runs.

    `EgressPolicy().total_timeout_seconds` rather than a literal 30: the
    point of deriving the budget is that changing the policy moves it, and a
    test asserting `75` against a hard-coded 30 would pass while the
    deployment's own number drifted.
    """
    call = net.EgressPolicy().total_timeout_seconds
    budget = wall_clock_for(lease_seconds=DEFAULT_LEASE_SECONDS, call_timeout_seconds=call)

    assert budget == 75.0
    assert budget + call + TURN_REPORT_MARGIN_SECONDS == DEFAULT_LEASE_SECONDS
    assert budget > 0, "a lease this short cannot host a turn loop at all"


def test_the_ninety_second_budget_is_refused() -> None:
    """The pairing this task was told not to ship, asserted as refused.

    90 + 30 is exactly the 120-second lease, so the loop would still be
    reporting after the reaper was entitled to take the row back - and a
    reclaimed lease with `side_effect_started_at` set is `needs_review`,
    which is a person's inbox rather than a retry. It is one subtraction
    away from looking safe, which is why it is a test and not a comment.
    """
    with pytest.raises(ValueError, match="do not fit in a 120s lease"):
        _runner(wall_clock_seconds=90.0)


def test_a_budget_that_fits_is_accepted() -> None:
    """The other side of the same check, so the refusal is not vacuous."""
    runner = _runner(wall_clock_seconds=75.0)
    assert runner is not None


@pytest.mark.parametrize("budget", [0.0, -1.0])
def test_a_non_positive_budget_is_refused(budget: float) -> None:
    """A zero budget would end every step on its second turn.

    Which is the current behaviour by another route, and that is exactly why
    it must not be reachable by configuration: a loop that cannot turn
    should say so at construction rather than look like a model that keeps
    asking for tools.
    """
    with pytest.raises(ValueError, match="positive wall clock"):
        _runner(wall_clock_seconds=budget)


@pytest.mark.parametrize("turns", [0, -1])
def test_a_step_must_be_allowed_at_least_one_turn(turns: int) -> None:
    with pytest.raises(ValueError, match="at least one turn"):
        _runner(max_turns=turns)


def test_the_default_turn_count_is_four() -> None:
    """Named, because the number is a decision and not an implementation.

    Four turns of worst-case latency is 120 seconds of calls, which is more
    than the budget above allows - deliberately. The two bounds are
    independent, and whichever binds first is the one that ends the step.
    """
    assert DEFAULT_MAX_TURNS == 4


# ------------------------------------------------------- the token per turn ---


def test_the_first_turn_carries_the_dispatch_token_unchanged() -> None:
    """Exactly what a one-turn step sent before this loop existed.

    A receiver deduping a retry on this string must not start seeing a
    different one because the sender grew a loop it does not use.
    """
    token = UUID("11111111-2222-3333-4444-555555555555")
    assert _turn_token(token, 1) == str(token)


def test_a_later_turn_carries_a_different_token() -> None:
    """Two turns are two requests, and sharing a key conflates them.

    A provider honouring the key could answer the second turn with the
    first turn's reply, which is the one failure mode an idempotency key
    has.
    """
    token = UUID("11111111-2222-3333-4444-555555555555")
    assert _turn_token(token, 2) == f"{token}:2"
    assert len({_turn_token(token, n) for n in (1, 2, 3, 4)}) == 4


# ---------------------------------------------------------------- the output ---


def _turn(number: int, *, inp: int = 10, out: int = 4) -> _Turn:
    return _Turn(
        number=number,
        input_tokens=inp,
        output_tokens=out,
        seconds=0.25,
        occurred_at=AT,
        stop_reason=StopReason.TOOL_USE,
        model="test-model",
    )


def test_one_turn_records_the_four_keys_it_always_recorded() -> None:
    """The compatibility guarantee, stated as an equality.

    A workflow may map `$.steps.x.output` *whole* into the next step's
    input, where every key becomes a line of the next prompt. So this is not
    a style preference: an extra key here changes what a downstream model is
    asked.
    """
    completion = SimpleNamespace(
        text="Four competitors.", stop_reason=StopReason.COMPLETED, model="test-model"
    )
    recorded = _output(completion, [_turn(1, inp=11, out=4)])  # type: ignore[arg-type]

    assert recorded == {
        "text": "Four competitors.",
        "stop_reason": "completed",
        "model": "test-model",
        "usage": {"input_tokens": 11, "output_tokens": 4},
    }


def test_several_turns_add_the_per_turn_detail() -> None:
    completion = SimpleNamespace(text="Done.", stop_reason=StopReason.COMPLETED, model="test-model")
    recorded = _output(completion, [_turn(1), _turn(2, inp=30, out=6)])  # type: ignore[arg-type]

    assert recorded["turns"] == 2
    assert recorded["usage"] == {"input_tokens": 40, "output_tokens": 10}
    assert [entry["turn"] for entry in recorded["turn_usage"]] == [1, 2]
    assert recorded["turn_usage"][1]["input_tokens"] == 30


def test_an_exhausted_step_records_the_spend_and_no_answer() -> None:
    """What was spent is recorded; what was half-said is not.

    `text` is absent on purpose. The model's last words are a fragment of a
    conversation that did not finish, and putting them under the key a
    successful step uses would let an input mapping read a half-answer as
    the result.
    """
    outcome = _exhausted(
        code="turn_budget_exhausted",
        error="the turn limit of 2 was reached",
        turns=[_turn(1), _turn(2)],
        plan=SimpleNamespace(provider_slug="anthropic", model_id="test-model"),  # type: ignore[arg-type]
    )

    assert outcome.error_code == "turn_budget_exhausted"
    assert outcome.retryable is False, "the next attempt would stop in the same place"
    assert outcome.output is not None
    assert "text" not in outcome.output
    assert outcome.output["usage"] == {"input_tokens": 20, "output_tokens": 8}
    assert _usage([_turn(1), _turn(2)]) == outcome.output["usage"]


# ------------------------------------------- the belief the criterion rested on ---


def test_a_metric_event_folds_into_nothing() -> None:
    """Why T7a's metric criterion was amended rather than implemented.

    The criterion said token counts should reach `metric_samples` "through
    the existing metric events - no new plumbing". They cannot: `metric` is
    not a namespace `fold` dispatches on, so a `metric.recorded` event is
    appended to `events` and changes nothing else. That is a decision
    `TelemetryRepository`'s docstring states - telemetry has its own tables
    so a producer's numbers do not churn the event cursor - rather than an
    omission to fix here.

    Asserted rather than read off the reducer table, because what matters is
    the behaviour a caller would get, not the shape of a dict.
    """
    envelope = parse_envelope(
        {
            "dedup_key": "probe:metric.recorded",
            "type": "metric.recorded",
            "protocol_version": PROTOCOL_VERSION,
            "occurred_at": AT.isoformat(),
            "subject": {"kind": "agent", "ref": "researcher"},
            "correlation": {},
            "payload": {"name": "managed_turn.input_tokens", "value": 11, "unit": "tokens"},
        }
    )

    assert fold(envelope) == ()


def test_the_metric_names_this_writes_are_the_ones_a_reader_queries() -> None:
    """Three names, exported so a cost query and this module agree on them.

    A dashboard matching `llm.tokens.input` against rows written as
    `managed_turn.input_tokens` finds nothing and reports zero spend, which
    is the most expensive kind of silent disagreement.
    """
    assert INPUT_TOKENS_METRIC == "managed_turn.input_tokens"
    assert OUTPUT_TOKENS_METRIC == "managed_turn.output_tokens"
    assert TURN_DURATION_METRIC == "managed_turn.duration_seconds"


def test_the_runner_reads_its_budget_from_the_policy_it_was_given() -> None:
    """A deployment with a shorter call timeout gets a longer loop.

    Built through the constructor rather than by calling `wall_clock_for`
    twice: what matters is that the runner reaches for the policy it was
    handed, so that changing the egress timeout moves the budget instead of
    silently invalidating it.
    """
    for call_timeout in (10.0, 30.0, 60.0):
        runner = _runner(policy=net.EgressPolicy(total_timeout_seconds=call_timeout))
        budget = runner._wall_clock_seconds
        assert budget == wall_clock_for(
            lease_seconds=DEFAULT_LEASE_SECONDS, call_timeout_seconds=call_timeout
        )
        assert budget + call_timeout + TURN_REPORT_MARGIN_SECONDS == DEFAULT_LEASE_SECONDS
