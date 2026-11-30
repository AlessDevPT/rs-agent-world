"""The per-tool-call authorization gate, as a pure decision.

T7b's first slice. The decision is a function over rows and identities, so
every clause of it is asserted here without a database: a grant somebody
disabled, a grant belonging to another project, a grant that does not say
what its tool can do. The integration suite then proves the rows are really
re-read at the moment of asking, which is the half a pure test cannot show.

**The property worth stating.** A managed agent's dispatch is classified
`READ`, and until this module existed that classification was the only thing
between a published workflow and a granted tool. It never was a gate:
`advance._not_executable_yet` refuses a *consequential* `tool_call` step, and
a tool a managed agent reaches for is not a step. So the test that matters
most below is the one proving the dispatch's own class cannot authorize
anything - not even when the dispatch is itself consequential.
"""

from __future__ import annotations

import inspect
import uuid
from typing import Any

from agentworld.domain.entities import Connection
from agentworld.domain.enums import ConnectionKind, SideEffect
from agentworld.domain.orchestration.advance import dispatchable_effects
from agentworld.domain.orchestration.tool_authorization import (
    EXECUTABLE_TOOL_EFFECTS,
    MAX_TOOL_NAME_LENGTH,
    SIDE_EFFECT_RANK,
    ToolRefusal,
    authorize_tool_call,
)

WORKSPACE = uuid.uuid4()
PROJECT = uuid.uuid4()
AGENT = uuid.uuid4()
TOOL = "web_search"


def _grant(
    *,
    tool_name: str | None = TOOL,
    side_effect: Any = "read",
    enabled: bool = True,
    requires_approval: bool = False,
    kind: ConnectionKind = ConnectionKind.GRANT_TOOL,
    source_kind: str = "agent",
    source_id: uuid.UUID | None = None,
    workspace_id: uuid.UUID | None = None,
    project_id: uuid.UUID | None = None,
) -> Connection:
    """One `connections` row, in the shape the policy reads it.

    `config` is assembled rather than passed, because the two keys the policy
    cares about are the two a grant records about a tool, and a test that
    passed the whole mapping would hide which key each case is about.
    """
    config: dict[str, Any] = {}
    if tool_name is not None:
        config["tool_name"] = tool_name
    if side_effect is not None:
        config["side_effect"] = side_effect
    return Connection(
        id=uuid.uuid4(),
        workspace_id=workspace_id or WORKSPACE,
        project_id=project_id or PROJECT,
        kind=kind,
        source_kind=source_kind,
        source_id=source_id or AGENT,
        target_kind="tool",
        target_id=uuid.uuid4(),
        config=config,
        requires_approval=requires_approval,
        enabled=enabled,
    )


def _decide(
    *grants: Connection,
    tool_name: str = TOOL,
    dispatch_effect: SideEffect = SideEffect.READ,
    project_effect: SideEffect | None = None,
) -> Any:
    """The question as the gate asks it: a managed turn is classified `READ`.

    `project_effect` defaults to `None` - the grants alone - because most
    clauses below are about one row. The project-wide class has its own
    section, and `test_tool_gate.py` is where the real table is read.
    """
    return authorize_tool_call(
        tool_name=tool_name,
        grants=grants,
        agent_id=AGENT,
        workspace_id=WORKSPACE,
        project_id=PROJECT,
        dispatch_effect=dispatch_effect,
        project_effect=project_effect,
    )


# ------------------------------------------------------------- the one yes ---


def test_an_enabled_read_grant_for_this_agent_here_is_authorized() -> None:
    """The only shape that passes, and all five facts matter.

    Enabled, a `grant_tool`, sourced from *this* agent, in this workspace and
    this project, stating an effect this release will execute. Every test
    below removes exactly one of those.
    """
    grant = _grant()

    decision = _decide(grant)

    assert decision.allowed
    assert decision.refusal is None
    assert decision.effect is SideEffect.READ
    assert decision.connection_id == grant.id
    assert TOOL in decision.reason


# ------------------------------------------------- the dispatch's own class ---


def test_a_consequential_tool_is_refused_through_a_read_dispatch() -> None:
    """The hole this slice closes.

    `advance()` stamps a managed turn `SideEffect.READ` because the turn
    reaches nothing outside AgentWorld, and a granted consequential tool
    would have reached outside it on that same dispatch. Nothing in the
    dispatch row said otherwise, and nothing checked.
    """
    decision = _decide(_grant(side_effect="consequential"))

    assert not decision.allowed
    assert decision.refusal is ToolRefusal.EFFECT_NOT_EXECUTABLE
    assert decision.effect is SideEffect.CONSEQUENTIAL


def test_not_even_a_consequential_dispatch_authorizes_a_consequential_tool() -> None:
    """The dispatch's class is a ceiling and never a grant.

    Raising it cannot authorize anything: the executable set is what decides,
    and `consequential` is outside it however the dispatch was decided. This
    is the test that would fail if someone later read the class as authority
    rather than as a bound - which is the easier of the two to write.

    **A dispatch classified this way never reaches the gate**, and this test
    does not claim otherwise: `StepRunner.perform` refuses a `consequential`
    dispatch outright - `DEAD`, `consequential_refused` - before it looks at
    the kind, so the shape under test here is one the worker rejects two
    steps earlier. Defence in depth over a row that could only arrive from
    somewhere `advance()` is not.
    """
    decision = _decide(
        _grant(side_effect="consequential"), dispatch_effect=SideEffect.CONSEQUENTIAL
    )

    assert not decision.allowed
    assert decision.refusal is ToolRefusal.EFFECT_NOT_EXECUTABLE


def test_a_write_tool_does_not_ride_a_read_dispatch() -> None:
    """A `write` tool is executable in principle and still refused here.

    Not because writing is dangerous - `dispatchable_effects()` allows it -
    but because *this* dispatch was decided as `READ`, and a call may not
    exceed the class its own work was classified under. Raising that class is
    `advance()`'s job, where the consequential refusal already lives.
    """
    decision = _decide(_grant(side_effect="write"))

    assert not decision.allowed
    assert decision.refusal is ToolRefusal.EXCEEDS_DISPATCH_CLASS
    assert decision.effect is SideEffect.WRITE


def test_a_write_tool_passes_under_a_write_dispatch() -> None:
    """The ceiling is a ceiling, not a ban: the same grant passes a class up."""
    decision = _decide(_grant(side_effect="write"), dispatch_effect=SideEffect.WRITE)

    assert decision.allowed
    assert decision.effect is SideEffect.WRITE
    assert "as a write tool" in decision.reason


def test_an_allowed_decision_does_not_call_a_raised_class_the_agents_own() -> None:
    """The reason has to say where a raised class came from.

    This agent's grant says `read` and the project says `write`, which under
    a `write` dispatch is still allowed - and calling that "this agent's
    write tool" would put a claim in the log that the grant contradicts.
    """
    decision = _decide(
        _grant(side_effect="read"),
        dispatch_effect=SideEffect.WRITE,
        project_effect=SideEffect.WRITE,
    )

    assert decision.allowed
    assert decision.effect is SideEffect.WRITE
    assert "classified write in this project" in decision.reason


# ------------------------------------------------------------ missing grants ---


def test_a_tool_nobody_granted_is_refused() -> None:
    """The common case, because the model chooses the name.

    A model can ask for anything, including a tool that does not exist, so
    the absence of a grant has to be an ordinary refusal rather than an
    error - and the name it chose is a lookup key and nothing more.
    """
    decision = _decide()

    assert not decision.allowed
    assert decision.refusal is ToolRefusal.NOT_GRANTED
    assert decision.connection_id is None


def test_a_grant_for_another_tool_authorizes_nothing() -> None:
    decision = _decide(_grant(tool_name="send_email"))

    assert decision.refusal is ToolRefusal.NOT_GRANTED


def test_a_grant_with_no_tool_name_authorizes_nothing() -> None:
    """`config` is free-form jsonb, so a grant naming no tool is reachable."""
    decision = _decide(_grant(tool_name=None))

    assert decision.refusal is ToolRefusal.NOT_GRANTED


def test_a_call_naming_no_tool_is_refused() -> None:
    decision = _decide(_grant(), tool_name="   ")

    assert decision.refusal is ToolRefusal.NOT_GRANTED


def test_a_grant_belonging_to_another_agent_is_refused() -> None:
    decision = _decide(_grant(source_id=uuid.uuid4()))

    assert decision.refusal is ToolRefusal.NOT_GRANTED


# -------------------------------------------------------- disabled and gated ---


def test_a_disabled_grant_is_refused_and_says_so() -> None:
    """Disabled is its own answer, not a missing grant.

    Somebody switched this off deliberately, and an operator reading an
    `audit_log` row wants to know that rather than being told the agent asked
    for something nobody ever granted it.
    """
    grant = _grant(enabled=False)

    decision = _decide(grant)

    assert not decision.allowed
    assert decision.refusal is ToolRefusal.GRANT_DISABLED
    assert decision.connection_id == grant.id


def test_an_approval_required_grant_is_refused() -> None:
    """`connections.requires_approval` stops being decorative here.

    The column has existed since migration 0007, whose comment says the gate
    "lives with the grant, not the UI" - and until now nothing read it for
    any decision at all. There is no approval workflow to satisfy it, so the
    only honest reading of the flag is a refusal.
    """
    decision = _decide(_grant(requires_approval=True))

    assert not decision.allowed
    assert decision.refusal is ToolRefusal.APPROVAL_REQUIRED


def test_approval_is_checked_before_the_effect() -> None:
    """A gated `read` tool is refused for being gated, not let through.

    Order matters for the reason an operator reads: a flag nobody can satisfy
    is the blocking fact, and reporting the effect instead would suggest the
    tool was the problem.
    """
    decision = _decide(_grant(side_effect="read", requires_approval=True))

    assert decision.refusal is ToolRefusal.APPROVAL_REQUIRED


# --------------------------------------------------------- unknown and unsaid ---


def test_a_grant_that_does_not_say_what_the_tool_does_is_refused() -> None:
    """Silence is not `read` here, and that is deliberate.

    `ConnectionRepository.tool_effects` and `_elevation_for` both default an
    absent `side_effect` to `read`; one is building a validation table and
    the other is deciding whether creating the grant needs an admin, and
    defaulting low is right for both. An execution gate may not infer that a
    tool is safe from a grant that never said so.
    """
    decision = _decide(_grant(side_effect=None))

    assert not decision.allowed
    assert decision.refusal is ToolRefusal.EFFECT_UNSTATED


def test_an_unreadable_effect_is_refused() -> None:
    decision = _decide(_grant(side_effect="superuser"))

    assert decision.refusal is ToolRefusal.EFFECT_UNKNOWN


def test_an_effect_that_is_not_even_a_string_is_refused() -> None:
    """`config` is jsonb: the value can be a number, a list or null."""
    for stated in (7, ["read"], {"effect": "read"}, True, ""):
        decision = _decide(_grant(side_effect=stated))
        assert decision.refusal is ToolRefusal.EFFECT_UNSTATED, stated


def test_a_connection_of_another_kind_is_not_a_tool_grant() -> None:
    """A `delegate` row carrying a `tool_name` grants no tool.

    `connections` is one table for every kind of standing grant, and `config`
    is free-form, so this row is writable today through the same endpoint.
    """
    decision = _decide(_grant(kind=ConnectionKind.DELEGATE))

    assert decision.refusal is ToolRefusal.WRONG_KIND


def test_a_grant_sourced_from_something_other_than_an_agent_is_refused() -> None:
    """`source_kind` is free text and the table is polymorphic by design."""
    decision = _decide(_grant(source_kind="workflow"))

    assert decision.refusal is ToolRefusal.UNSUPPORTED_SOURCE


# ------------------------------------------------------------------- tenancy ---


def test_a_grant_from_another_workspace_is_refused() -> None:
    """Checked against the row rather than trusted from the query.

    The rows arrive from a scoped repository under row-level security, so
    this should be unreachable - and an authorization function whose
    correctness depends on its caller having written the right `WHERE` is one
    refactor away from being wrong.
    """
    decision = _decide(_grant(workspace_id=uuid.uuid4()))

    assert decision.refusal is ToolRefusal.WRONG_TENANT


def test_a_grant_from_another_project_is_refused() -> None:
    """The likelier of the two: one workspace, many projects, one agent id."""
    decision = _decide(_grant(project_id=uuid.uuid4()))

    assert decision.refusal is ToolRefusal.WRONG_PROJECT


# ---------------------------------------------------------- several grants ---


def test_the_strictest_grant_wins() -> None:
    """Two rows for one tool are two statements about it, and the cautious
    one is a statement too.

    The same rule `ConnectionRepository.tool_effects` applies when two grants
    disagree, which is what keeps a validator's view of a tool and the gate's
    view of it from diverging.
    """
    decision = _decide(_grant(side_effect="read"), _grant(side_effect="consequential"))

    assert not decision.allowed
    assert decision.refusal is ToolRefusal.EFFECT_NOT_EXECUTABLE
    assert decision.effect is SideEffect.CONSEQUENTIAL


def test_one_gated_grant_among_several_refuses_the_call() -> None:
    decision = _decide(_grant(), _grant(requires_approval=True))

    assert decision.refusal is ToolRefusal.APPROVAL_REQUIRED


def test_a_disabled_row_beside_an_enabled_one_does_not_refuse() -> None:
    """Disabling one of two grants leaves the other one standing.

    The disabled row is read - that is what makes `GRANT_DISABLED` reachable
    - and it must not be read as a statement against the enabled one.

    Both rows are `read` here, and that is not incidental: a *disabled*
    consequential row still classifies the name consequential project-wide,
    because `tool_effects` has no `enabled` filter. The project-wide section
    below is where that case lives, and it refuses.
    """
    decision = _decide(_grant(enabled=False), _grant())

    assert decision.allowed
    assert decision.effect is SideEffect.READ


def test_an_unusable_grant_does_not_hide_a_usable_one() -> None:
    """A row for another project beside a real grant: the real one answers."""
    decision = _decide(_grant(project_id=uuid.uuid4()), _grant())

    assert decision.allowed


# ------------------------------------------------------ the project's class ---


def test_the_project_wide_class_raises_the_bar() -> None:
    """A `read` label on your own grant is not the last word.

    `tool_effects` classifies a tool name across the whole project - every
    grant, enabled or not, whoever holds it - and `advance()` and
    `validate()` both read it. Without this clause a member could grant
    themselves `send_email` labelled `read`, which is a member-level write,
    and be authorized for a tool the rest of the system calls consequential.
    """
    decision = _decide(_grant(side_effect="read"), project_effect=SideEffect.CONSEQUENTIAL)

    assert not decision.allowed
    assert decision.refusal is ToolRefusal.EFFECT_NOT_EXECUTABLE
    assert decision.effect is SideEffect.CONSEQUENTIAL
    assert "another grant in this project" in decision.reason


def test_a_project_raised_refusal_does_not_blame_the_local_grant() -> None:
    """A refusal the project caused must not point at this agent's grant.

    The reason says another grant in this project classifies the tool
    worse, so an operator following `connection_id` would land on a row
    saying `read` and conclude the gate is broken. `tool_effects` aggregates
    configs and returns no ids, so there is no honest id for this branch and
    `None` is the truthful answer.
    """
    decision = _decide(_grant(side_effect="read"), project_effect=SideEffect.CONSEQUENTIAL)

    assert decision.refusal is ToolRefusal.EFFECT_NOT_EXECUTABLE
    assert decision.connection_id is None
    assert "another grant in this project" in decision.reason


def test_a_refusal_from_this_agents_own_grant_still_names_it() -> None:
    """The other side of it, so `None` is not simply always the answer."""
    grant = _grant(side_effect="consequential")

    decision = _decide(grant, project_effect=SideEffect.CONSEQUENTIAL)

    assert decision.refusal is ToolRefusal.EFFECT_NOT_EXECUTABLE
    assert decision.connection_id == grant.id, "this grant is the one that says so"


def test_the_project_wide_class_can_push_a_read_grant_over_the_ceiling() -> None:
    """The same raise, landing on the dispatch ceiling rather than the floor."""
    decision = _decide(_grant(side_effect="read"), project_effect=SideEffect.WRITE)

    assert decision.refusal is ToolRefusal.EXCEEDS_DISPATCH_CLASS
    assert decision.effect is SideEffect.WRITE


def test_the_project_wide_class_cannot_lower_the_bar() -> None:
    """Refuse-only: a lenient project class cannot rescue a strict grant."""
    decision = _decide(_grant(side_effect="consequential"), project_effect=SideEffect.READ)

    assert decision.refusal is ToolRefusal.EFFECT_NOT_EXECUTABLE
    assert decision.effect is SideEffect.CONSEQUENTIAL


def test_the_project_wide_class_cannot_supply_a_missing_one() -> None:
    """Nor can it stand in for a grant that never said what its tool does.

    The unstated refusal fires first, deliberately: `tool_effects` defaults
    an absent `side_effect` to `read`, and letting that default authorize the
    call would route around the stricter reading this gate exists to apply.
    """
    decision = _decide(_grant(side_effect=None), project_effect=SideEffect.READ)

    assert decision.refusal is ToolRefusal.EFFECT_UNSTATED


# --------------------------------------------------------- what the model sends ---


def test_a_tool_name_longer_than_the_bound_is_refused() -> None:
    """The name is unbounded text the model chose, and it gets stored.

    It reaches an append-only `audit_log` row, so the bound is here rather
    than at the writer: refused, not truncated into a lookup that misses for
    a reason nobody could reconstruct from the row - and what comes back is
    bounded too, because that is what gets written.
    """
    decision = _decide(_grant(), tool_name="x" * (MAX_TOOL_NAME_LENGTH + 1))

    assert decision.refusal is ToolRefusal.NAME_REJECTED
    assert len(decision.tool_name) == MAX_TOOL_NAME_LENGTH


def test_a_name_at_the_bound_is_still_decided_on_its_grant() -> None:
    """The bound is a bound, not an off-by-one that refuses real names."""
    name = "x" * MAX_TOOL_NAME_LENGTH

    decision = _decide(_grant(tool_name=name), tool_name=name)

    assert decision.allowed


# --------------------------------------------------------- the two invariants ---


def test_the_rank_is_total_over_every_side_effect() -> None:
    """A member added later must earn a rank rather than inherit one.

    Without this, a fourth `SideEffect` would be unranked, `SIDE_EFFECT_RANK`
    would raise inside a worker, and - worse, if someone caught that with a
    default - would sort as the least dangerous thing in the table.
    """
    assert set(SIDE_EFFECT_RANK) == set(SideEffect)


def test_the_tool_gate_can_never_authorize_more_than_the_dispatch_gate() -> None:
    """The floor holds in both directions.

    `dispatchable_effects()` is what a *dispatch* may carry in this release;
    a tool call happens inside one, so the set here must be a subset of it. A
    tool gate that allowed more than the dispatch gate would be a hole in the
    floor rather than a floor.
    """
    assert EXECUTABLE_TOOL_EFFECTS.issubset(dispatchable_effects())
    assert SideEffect.CONSEQUENTIAL not in EXECUTABLE_TOOL_EFFECTS


def test_the_decision_cannot_see_what_the_model_sent() -> None:
    """Neither the arguments nor the tool definition are inputs.

    Asserted on the signature, because this is a property of the interface
    rather than of a code path: a later change that passed the model's input
    in - to "validate the arguments against the schema", say - would make the
    model a participant in its own authorization, and it has to fail here
    rather than in review.
    """
    taken = set(inspect.signature(authorize_tool_call).parameters)

    assert taken == {
        "tool_name",
        "grants",
        "agent_id",
        "workspace_id",
        "project_id",
        "dispatch_effect",
        "project_effect",
    }
