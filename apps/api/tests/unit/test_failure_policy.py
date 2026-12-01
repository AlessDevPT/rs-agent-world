"""`on_failure`: the policy T8 reads, and the single value Phase 3 implements.

The *behaviour* here is not new - `advance._settle` has ended an execution
whose step failed since T4. What T8 adds is that the policy is **read**: taken
off the authored graph, refused when it names one of the two Phase 5 values,
and projected onto the frozen row. That is what makes `_settle`'s
unconditional rule the same sentence as `02-ORCHESTRATION.md`'s "any failed
with on_failure='fail'" - an invariant, rather than a coincidence that nothing
enforced.

This file covers the mapping and the vocabulary. `test_validate.py` covers the
refusal, `test_advance.py` the decision-time gate, and the integration suites
the publish refusal and the projection.
"""

from __future__ import annotations

import uuid
from typing import Any

import pytest

from agentworld.domain.entities import WorkflowDraft
from agentworld.domain.enums import AgentInteractionMode
from agentworld.domain.orchestration import (
    DEFAULT_ON_FAILURE,
    SUPPORTED_ON_FAILURE,
    AgentFacts,
)
from agentworld.repositories import models as m
from agentworld.services.definitions import definition_for_execution

MANAGED = {
    "researcher": AgentFacts(agent_key="researcher", interaction_mode=AgentInteractionMode.MANAGED)
}


def _mapped(step: dict[str, Any]) -> str:
    """The `on_failure` one authored step arrives with."""
    draft = WorkflowDraft(
        id=uuid.uuid4(),
        workflow_id=uuid.uuid4(),
        version=1,
        graph={"steps": [{"step_key": "work", "kind": "agent_task", **step}], "edges": []},
    )
    definition = definition_for_execution(draft, MANAGED, {}, approvers=2)
    return definition.steps[0].on_failure


def test_a_graph_that_says_nothing_about_failure_gets_the_default() -> None:
    """Every graph published before T8 is this case, and the column agrees."""
    assert _mapped({"agent_key": "researcher"}) == DEFAULT_ON_FAILURE


@pytest.mark.parametrize("authored", ["continue", "route", "  continue  ", "nonsense"])
def test_an_unsupported_policy_reaches_the_validator_verbatim(authored: str) -> None:
    """The mapping must not be the place that silently fixes this.

    A value this release does not implement has to survive as far as
    `validate`, which is the only thing that can refuse it with a code and a
    pointer. Defaulting it here instead would be the bug T8 exists to close:
    a step saying `continue` treated as `fail`, with nobody told. Stripped,
    because surrounding whitespace is not a different policy.
    """
    assert _mapped({"agent_key": "researcher", "on_failure": authored}) == authored.strip()


@pytest.mark.parametrize("authored", [None, "", "   ", 7, 1.5, True, {"fail": True}, ["fail"]])
def test_a_policy_that_is_not_a_usable_string_becomes_the_default(authored: Any) -> None:
    """`definition_for_execution` is total over nonsense by contract.

    A graph whose `on_failure` is a number was written by no editor in this
    system, and an exception here would stop a draft being validated at all -
    which is the one thing a checker must never do to a half-finished graph.
    """
    assert _mapped({"agent_key": "researcher", "on_failure": authored}) == DEFAULT_ON_FAILURE


def test_the_supported_policy_is_one_the_column_already_accepts() -> None:
    """The two vocabularies, paired in the one place that may see both.

    `SUPPORTED_ON_FAILURE` lives in the domain and `ON_FAILURE` in the
    repository, and the domain may not import the repository - the import
    contracts forbid it - so nothing in `src/` can state this relation. A
    policy the domain allowed and the check constraint refused would be a
    publish that validates and then violates a constraint.
    """
    assert set(m.ON_FAILURE) >= SUPPORTED_ON_FAILURE
    assert DEFAULT_ON_FAILURE in m.ON_FAILURE
    assert set(m.ON_FAILURE) - SUPPORTED_ON_FAILURE == {"continue", "route"}, (
        "the deferred policies changed; P6 defers exactly these two to Phase 5"
    )


def test_the_default_is_the_columns_server_default() -> None:
    """Two files saying `fail`, asserted rather than assumed.

    `workflow_steps.on_failure` defaults to `'fail'` in the schema and
    `StepDefinition.on_failure` defaults to `"fail"` in the domain. A publish
    now passes the value explicitly, so the two agreeing is no longer
    load-bearing for *writes* - but a row written before T8, which 0018
    makes it impossible to correct, is readable only under the assumption
    that they did agree.
    """
    default = m.WorkflowStep.__table__.c.on_failure.server_default
    arg = getattr(default, "arg", default)
    assert str(getattr(arg, "text", arg)).strip("'") == DEFAULT_ON_FAILURE
