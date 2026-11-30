"""Whether one tool call may happen, decided again at the last moment.

A managed turn's dispatch is classified once, by `advance()`, and that
classification describes the **turn**: a model call that reaches nothing
outside AgentWorld, hence `SideEffect.READ`. It says nothing about the tools
the model may ask for during that turn - `advance()` stamps `READ` and
states, in a comment beside the stamp, that the turn's own tool calls are
"classified and gated individually by the step runner". This module is that
gate. Until it existed, that comment described nothing: the only
consequential refusal in the system is `_not_executable_yet`, which fires
for a `tool_call` *step* and never for a tool a managed agent reaches for.

**This is an authorization decision and not an execution one.** Nothing here
calls a tool, and nothing in this release can. What it answers is the
question an executor has to ask before it acts, and the answer is a refusal
unless every clause below holds.

**Why the answer cannot be reused.** A grant is a row somebody may disable,
re-point, re-class or delete while a step is in flight, and a turn loop may
make several calls under one lease. So the facts are read immediately before
the operation rather than carried from whenever the tools were discovered;
`services.tool_gate.ToolGate` does that reading, and this function is what it
asks. A decision this function returned a moment ago is evidence about a row
as it was, not permission to act now.

**Fail closed is the whole design.** Every unknown is a refusal: no grant, a
disabled grant, a row belonging to another tenant or project, a source kind
that is not an agent, a `side_effect` this release cannot parse *or one the
grant does not state*, and a grant whose own `requires_approval` flag is set
while there is no approval workflow to satisfy it.

**What is deliberately not an input.** The model's `ToolDefinition` and its
arguments. The tool's *name* is a lookup key and nothing more - the thing
being authorized is the grant, not the request - and the arguments are never
read by anything on this path, which is why no clause here can be bent by
what the model sent.

**A tool's class is a property of the project, not of one grant.** There is
no `tools` table, so a tool *is* its name, and two agents may hold grants for
the same name that disagree about what it does.
`ConnectionRepository.tool_effects` resolves that project-wide and
strictest-wins - over every grant, enabled or not, whoever holds it - and
both `advance()` and `validate()` classify from it. So a tool another agent
holds as consequential is consequential here too, and this function takes
`project_effect` as a second, **refuse-only** input: it raises the class and
never lowers it, and it can never supply one the grants did not state.
Without it a member could label their own grant `read` - a member-level
write - and be authorized for a tool the rest of the system calls
consequential.

One divergence from the two existing readers of `config["side_effect"]`,
stated because it is deliberate rather than an oversight.
`ConnectionRepository.tool_effects` and `services.definitions._elevation_for`
both treat an **absent** `side_effect` as `READ`: the first is building a
display and validation table, the second is deciding whether creating the
grant needs an admin, and defaulting low is right for both. An execution
gate may not infer `READ` from silence - a grant that does not say what it
can do has not said it is safe - so absence is `EFFECT_UNSTATED` here. What
this module keeps from them is the rule that the **strictest grant wins**
where two grants name the same tool and disagree.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from enum import StrEnum
from typing import Final
from uuid import UUID

from agentworld.domain.entities import Connection
from agentworld.domain.enums import ConnectionKind, SideEffect

#: The longest tool name this gate will carry. The name comes from the
#: model, so it is unbounded text chosen outside the trust boundary, and it
#: reaches an append-only `audit_log` row. A longer one is refused rather
#: than truncated: truncating would make the lookup miss for a reason nobody
#: reading the row afterwards could reconstruct.
MAX_TOOL_NAME_LENGTH: Final = 128

#: The only `connections.source_kind` that can authorize an agent's call.
#: That column is free text and the table is polymorphic by design, so a
#: grant whose source is something else is not a statement about this agent
#: and cannot be read as one.
AGENT_SOURCE: Final = "agent"

#: How much each effect can be regretted, as a total order over `SideEffect`.
#: Total on purpose: a member added later with no rank here fails
#: `tests/unit/test_tool_authorization.py` rather than quietly sorting as the
#: least dangerous thing in the table and slipping under the ceiling below.
SIDE_EFFECT_RANK: Final[Mapping[SideEffect, int]] = {
    SideEffect.READ: 0,
    SideEffect.WRITE: 1,
    SideEffect.CONSEQUENTIAL: 2,
}

#: What a tool call may do in this release. The same two members
#: `advance.dispatchable_effects()` allows a *dispatch* to carry, and a test
#: asserts this set is a subset of that one - a tool gate that could
#: authorize more than the dispatch gate would be a hole in the floor rather
#: than a floor. `CONSEQUENTIAL` is absent from both, and its absence is the
#: execution-safety guarantee.
EXECUTABLE_TOOL_EFFECTS: Final[frozenset[SideEffect]] = frozenset(
    {SideEffect.READ, SideEffect.WRITE}
)


class ToolRefusal(StrEnum):
    """Why a tool call was refused, in terms an operator can act on.

    One member per reason rather than one message, because these are read
    from an `audit_log` row and counted: "this agent is asking for a tool
    nobody granted it" and "somebody switched that grant off an hour ago"
    look identical in prose and want different answers.
    """

    #: No enabled grant names this tool for this agent. Also the answer when
    #: the model invents a tool name, which it can, so this is the common one.
    NOT_GRANTED = "tool_not_granted"
    #: A grant names it and somebody turned the grant off.
    GRANT_DISABLED = "tool_grant_disabled"
    #: The row is not a `grant_tool` connection at all.
    WRONG_KIND = "tool_grant_wrong_kind"
    #: Its source is not an agent, so it grants nothing to one.
    UNSUPPORTED_SOURCE = "tool_grant_unsupported_source"
    #: The row belongs to another workspace. Reaching this means a caller
    #: passed rows it did not read in the dispatch's own scope.
    WRONG_TENANT = "tool_grant_wrong_tenant"
    #: The row belongs to another project in this workspace.
    WRONG_PROJECT = "tool_grant_wrong_project"
    #: The grant does not say what the tool can do. See the module docstring:
    #: silence is not `read` here, though it is for the two existing readers.
    EFFECT_UNSTATED = "tool_effect_unstated"
    #: It says something this release cannot parse as a `SideEffect`.
    EFFECT_UNKNOWN = "tool_effect_unknown"
    #: A real effect this release will not execute unattended, which today
    #: means `consequential`: an effect that reaches outside AgentWorld and
    #: cannot be taken back.
    EFFECT_NOT_EXECUTABLE = "tool_effect_not_executable"
    #: The tool's effect is executable in principle but exceeds the class its
    #: own dispatch was decided under. The dispatch's class is a ceiling and
    #: never a grant.
    EXCEEDS_DISPATCH_CLASS = "tool_effect_exceeds_dispatch_class"
    #: The grant itself says every use needs approving, and no approval
    #: workflow exists to approve it.
    APPROVAL_REQUIRED = "tool_approval_required"
    #: The model asked for a name longer than this gate will carry.
    NAME_REJECTED = "tool_name_rejected"
    #: The model asked for more calls in one turn than the gate will decide.
    #: Not a judgement about any of them: a bound on what one turn can make
    #: this process do, since every decision is a transaction and every
    #: refusal is a row.
    TOO_MANY_CALLS = "tool_too_many_calls"


@dataclass(frozen=True, slots=True)
class ToolAuthorization:
    """The decision, and the facts it was taken on.

    `reason` is for an operator - a log line or an audit row - and names the
    tool and the rule. It never carries the grant's configuration or the
    model's arguments, and it is not what goes back to the model: the step
    runner tells the model that a call was refused without telling it which
    rule refused it, because a model does not need to know and asking it to
    probe is not a feature.
    """

    tool_name: str
    allowed: bool
    refusal: ToolRefusal | None
    reason: str
    #: The effect the decision was taken about, where one was established.
    effect: SideEffect | None = None
    #: The grant the decision rests on - the strictest one, where several
    #: name the same tool. `None` when no grant got far enough to name, and
    #: also when the refusal came from the project's classification rather
    #: than from this agent's own grant: `tool_effects` returns no ids, so
    #: naming the local row there would send an operator to a grant that
    #: says something milder than the reason does.
    connection_id: UUID | None = None


def authorize_tool_call(
    *,
    tool_name: str,
    grants: Sequence[Connection],
    agent_id: UUID,
    workspace_id: UUID,
    project_id: UUID,
    dispatch_effect: SideEffect,
    project_effect: SideEffect | None = None,
) -> ToolAuthorization:
    """Whether this agent may have this tool called for it, right now.

    `grants` is every `grant_tool` row this agent holds for this tool as it
    stands at the moment of asking, **disabled rows included** - the caller
    reads them in the dispatch's own tenant scope and does not filter, so
    that "nobody granted this" and "somebody switched it off" stay different
    answers. Passing a filtered list weakens nothing except the precision of
    the refusal.

    The identity arguments are checked against each row rather than trusted
    from the query that found them. That is belt and braces on purpose: the
    rows arrive from a scoped repository under row-level security, and the
    one thing worse than checking twice is an authorization function whose
    correctness depends on its caller having written the right `WHERE`.

    `project_effect` is how the project as a whole classifies this name -
    `ConnectionRepository.tool_effects` - and it is refuse-only: it raises the
    class where it is stricter than this agent's own grants and is ignored
    where it is not. `None` asks about the grants alone, which is what the
    unit tests do and what no production caller should.

    Determinism: where several grants name the same tool, the strictest wins,
    and where several would refuse, the first refusal in the caller's order
    is reported. The repository orders by creation time, so the same rows
    give the same answer and the same reason every time.
    """
    name = tool_name.strip()
    if not name:
        return _refused(
            "",
            ToolRefusal.NOT_GRANTED,
            "the model asked for a tool without naming one",
        )
    if len(name) > MAX_TOOL_NAME_LENGTH:
        # Bounded before it is returned, because the caller records what comes
        # back - `tool_name` on this decision reaches `audit_log` - and the
        # model chose it.
        return _refused(
            name[:MAX_TOOL_NAME_LENGTH],
            ToolRefusal.NAME_REJECTED,
            f"the model asked for a tool name longer than {MAX_TOOL_NAME_LENGTH} characters",
        )

    if dispatch_effect not in SIDE_EFFECT_RANK:  # pragma: no cover - rank is total
        return _refused(
            name,
            ToolRefusal.EFFECT_UNKNOWN,
            f"'{name}' was asked for under a dispatch class this release does not rank",
        )

    claimed = [grant for grant in grants if _claims(grant, name)]
    if not claimed:
        return _refused(
            name, ToolRefusal.NOT_GRANTED, f"no connection grants '{name}' to this agent"
        )

    eligible: list[Connection] = []
    structural: ToolRefusal | None = None
    for grant in claimed:
        refusal = _structural_refusal(
            grant, agent_id=agent_id, workspace_id=workspace_id, project_id=project_id
        )
        if refusal is None:
            eligible.append(grant)
        elif structural is None:
            structural = refusal
    if not eligible:
        assert structural is not None  # a claimed grant is eligible or refused
        return _refused(name, structural, _structural_reason(name, structural))

    enabled = [grant for grant in eligible if grant.enabled]
    if not enabled:
        return _refused(
            name,
            ToolRefusal.GRANT_DISABLED,
            f"every connection granting '{name}' to this agent is disabled",
            connection_id=eligible[0].id,
        )

    # The strictest grant wins from here, which for the approval flag means
    # that one grant requiring approval is enough to refuse: two rows for one
    # tool are two statements about it, and the cautious one is a statement
    # too.
    for grant in enabled:
        if grant.requires_approval:
            return _refused(
                name,
                ToolRefusal.APPROVAL_REQUIRED,
                f"the grant for '{name}' requires an approval for every use, and "
                "approvals are not available yet",
                connection_id=grant.id,
            )

    worst: SideEffect | None = None
    holder: Connection | None = None
    for grant in enabled:
        stated = grant.config.get("side_effect")
        if not isinstance(stated, str) or not stated:
            return _refused(
                name,
                ToolRefusal.EFFECT_UNSTATED,
                f"a connection granting '{name}' does not say what the tool can do",
                connection_id=grant.id,
            )
        effect = _parsed(stated)
        if effect is None:
            return _refused(
                name,
                ToolRefusal.EFFECT_UNKNOWN,
                f"a connection granting '{name}' states an effect this release cannot read",
                connection_id=grant.id,
            )
        if worst is None or SIDE_EFFECT_RANK[effect] > SIDE_EFFECT_RANK[worst]:
            worst, holder = effect, grant

    assert worst is not None and holder is not None  # `enabled` is not empty

    if project_effect is not None and project_effect not in SIDE_EFFECT_RANK:
        return _refused(  # pragma: no cover - the rank is total over the enum
            name,
            ToolRefusal.EFFECT_UNKNOWN,
            f"the project classifies '{name}' as something this release cannot read",
            connection_id=holder.id,
        )
    elsewhere = (
        project_effect is not None and SIDE_EFFECT_RANK[project_effect] > SIDE_EFFECT_RANK[worst]
    )
    if elsewhere:
        assert project_effect is not None  # `elsewhere` says so
        worst = project_effect
    # Said in the reason rather than in a separate code, so an operator
    # reading `tool_effect_not_executable` against a grant that says `read`
    # is told why in the same row.
    aside = " as another grant in this project classifies it" if elsewhere else ""
    # And not attributed to this agent's grant, which did not cause it.
    # `tool_effects` aggregates configs and returns no ids, so there is no
    # honest id to put here: a reader following the local one would find a
    # row saying something milder than the refusal does.
    blame = None if elsewhere else holder.id

    if worst not in EXECUTABLE_TOOL_EFFECTS:
        return _refused(
            name,
            ToolRefusal.EFFECT_NOT_EXECUTABLE,
            f"'{name}' is a {worst.value} tool{aside}, and this release executes no "
            f"{worst.value} tool unattended",
            effect=worst,
            connection_id=blame,
        )
    if SIDE_EFFECT_RANK[worst] > SIDE_EFFECT_RANK[dispatch_effect]:
        return _refused(
            name,
            ToolRefusal.EXCEEDS_DISPATCH_CLASS,
            f"'{name}' is a {worst.value} tool{aside} and its dispatch was decided as "
            f"{dispatch_effect.value}",
            effect=worst,
            connection_id=blame,
        )

    return ToolAuthorization(
        tool_name=name,
        allowed=True,
        refusal=None,
        # The allowed path keeps the id: here the grant is what authorizes.
        # The class may still have come from elsewhere in the project, and
        # saying so beats calling it "this agent's write tool" when this
        # agent's grant says `read`.
        reason=(
            f"'{name}' is granted to this agent and classified {worst.value} in this project"
            if elsewhere
            else f"'{name}' is granted to this agent as a {worst.value} tool"
        ),
        effect=worst,
        connection_id=holder.id,
    )


def _claims(grant: Connection, name: str) -> bool:
    """Whether this row says anything about a tool of this name.

    The kind is not checked here, so a row of the wrong kind that carries a
    `tool_name` reaches the structural check and earns a named refusal rather
    than being silently invisible.
    """
    stated = grant.config.get("tool_name")
    return isinstance(stated, str) and stated == name


def _structural_refusal(
    grant: Connection, *, agent_id: UUID, workspace_id: UUID, project_id: UUID
) -> ToolRefusal | None:
    """Whether this row is a grant *to this agent, here*, or why it is not.

    Order matters only for the reported reason, and it runs from the broadest
    mismatch to the narrowest: a row of another kind is not a tool grant
    whatever tenant it is in.
    """
    if grant.kind is not ConnectionKind.GRANT_TOOL:
        return ToolRefusal.WRONG_KIND
    if grant.source_kind != AGENT_SOURCE:
        return ToolRefusal.UNSUPPORTED_SOURCE
    if grant.workspace_id != workspace_id:
        return ToolRefusal.WRONG_TENANT
    if grant.project_id != project_id:
        return ToolRefusal.WRONG_PROJECT
    if grant.source_id != agent_id:
        return ToolRefusal.NOT_GRANTED
    return None


def _structural_reason(name: str, refusal: ToolRefusal) -> str:
    return {
        ToolRefusal.WRONG_KIND: f"the connection naming '{name}' is not a tool grant",
        ToolRefusal.UNSUPPORTED_SOURCE: (
            f"the connection granting '{name}' is not sourced from an agent"
        ),
        ToolRefusal.WRONG_TENANT: f"the connection granting '{name}' belongs to another workspace",
        ToolRefusal.WRONG_PROJECT: f"the connection granting '{name}' belongs to another project",
        ToolRefusal.NOT_GRANTED: f"no connection grants '{name}' to this agent",
    }[refusal]


def _parsed(stated: str) -> SideEffect | None:
    """The member for a grant's `side_effect`, or None if there is none.

    `None` covers both a string this vocabulary does not have and - were a
    member ever added without a rank - one it cannot order. Both are refusals
    at the call site; neither is a crash in a worker.
    """
    try:
        effect = SideEffect(stated)
    except ValueError:
        return None
    return effect if effect in SIDE_EFFECT_RANK else None


def _refused(
    tool_name: str,
    refusal: ToolRefusal,
    reason: str,
    *,
    effect: SideEffect | None = None,
    connection_id: UUID | None = None,
) -> ToolAuthorization:
    return ToolAuthorization(
        tool_name=tool_name,
        allowed=False,
        refusal=refusal,
        reason=reason,
        effect=effect,
        connection_id=connection_id,
    )
