"""The boundary a tool call has to come through, and the only one.

`domain.orchestration.tool_authorization` decides; this reads the facts it
decides on and records what was decided. The two are apart for the usual
reason - the decision is a pure function a test can exercise without a
database - and together they are the gate the comment in `advance()` has
been promising: *the turn's own tool calls are classified and gated
individually by the step runner*.

**The read happens here, immediately before the question is asked.** Not at
discovery, not once per step, not once per lease. A grant is a row somebody
may disable or delete while a turn loop is running, and a loop may ask
several times under one lease, so every ask gets its own read in the
dispatch's own tenant scope. That is the whole reason this is a service and
not a dataclass passed down from `_plan`.

**Nothing here executes anything, and nothing here pretends to.** An
earlier draft carried a `run_if_authorized(operation=...)` helper, on the
reasoning that an executor should have one obvious way in. It was removed on
review: it guaranteed only that the decision came first, while an executor
also needs the in-flight marker the reaper reads
(`dispatch_claims.mark_side_effect_started`), a real bound on the call
(`asyncio.timeout`, since the egress policy's timeout is per phase), and a
classified failure - all of which `_managed_agent_turn` already does around
its own outbound call and none of which that helper did. A guard whose name
promises safety it does not provide is worse than no guard, so the executor
will call `decide` and own those three things itself.

**Refusals are audited and are not events.** One `audit_log` row per refused
call, `actor_type="system"` as the lease reaper writes its recoveries, in the
same transaction as the read it was decided on. Not `tool.denied`: that event
folds into a `runs` row, a managed dispatch has none, and emitting a protocol
event the reducers cannot land is a separate decision with its own design
question. The audit row needs neither.

Nothing in the row or the log line carries the model's arguments. They are
not read on this path at all - the tool's name is a lookup key and the grant
is the authority - so there is no redaction step to forget.
"""

from __future__ import annotations

from collections.abc import Sequence
from uuid import UUID

from agentworld.domain.orchestration.tool_authorization import (
    MAX_TOOL_NAME_LENGTH,
    ToolAuthorization,
    ToolRefusal,
    authorize_tool_call,
)
from agentworld.infra.logging import get_logger
from agentworld.repositories.base import TenantScope
from agentworld.repositories.dispatches import ClaimedDispatch
from agentworld.repositories.unit_of_work import UnitOfWorkFactory

log = get_logger(__name__)

#: What a refused call is called in `audit_log`. Dotted and lower case like
#: `dispatch.recovered`, and deliberately not `tool.denied`, which is a
#: protocol event type: a reader grepping for one must not find the other.
TOOL_REFUSED_ACTION = "tool.refused"

#: How many of one turn's tool calls this gate will decide. A `tool_use`
#: answer may carry any number of blocks, every decision is a transaction and
#: every refusal is a row in an append-only table, and the number is chosen
#: by the model. The calls past this one are refused without a read, which is
#: both the cheap answer and the safe one.
MAX_TOOL_CALLS_PER_TURN = 8


class ToolGate:
    """Authorization for one tool call, re-read every time it is asked.

    Built from the factory the step runner already holds, so no construction
    site changes and no caller has to remember to wire it: a runner without a
    gate would be a runner that cannot refuse.
    """

    def __init__(self, factory: UnitOfWorkFactory) -> None:
        self._factory = factory

    async def decide(
        self, claimed: ClaimedDispatch, *, agent_id: UUID, tool_name: str
    ) -> ToolAuthorization:
        """Whether this call may happen, on the facts as they are right now.

        One transaction: the read and the audit row for a refusal are the
        same unit, so a refusal that was recorded was decided on rows that
        were really there, and a rolled-back read leaves no claim either way.

        The dispatch's own class is passed in as a ceiling and never as
        authority - `authorize_tool_call` can only use it to refuse.
        """
        async with self._factory.begin(visible_workspaces={claimed.workspace_id}) as work:
            scope = TenantScope(claimed.workspace_id, claimed.project_id)
            connections = work.connections(scope)
            grants = await connections.grants_for_tool(agent_id=agent_id, tool_name=tool_name)
            # The project's own classification of this name, read in the same
            # transaction as the grants so the two cannot describe different
            # moments. It can only refuse: a tool another agent holds as
            # consequential is consequential here, because until tools have a
            # table a tool *is* its name - and `advance()` and `validate()`
            # already classify from this table.
            classified = await connections.tool_effects()
            decision = authorize_tool_call(
                tool_name=tool_name,
                grants=grants,
                agent_id=agent_id,
                workspace_id=claimed.workspace_id,
                project_id=claimed.project_id,
                dispatch_effect=claimed.side_effect_class,
                project_effect=classified.get(tool_name),
            )
            if not decision.allowed:
                assert decision.refusal is not None  # a refusal always names its rule
                log.warning(
                    "tool_call_refused",
                    dispatch_id=str(claimed.id),
                    step_key=claimed.step_key,
                    attempt=claimed.attempt,
                    agent_id=str(agent_id),
                    tool=decision.tool_name,
                    refusal=decision.refusal.value,
                    dispatch_class=claimed.side_effect_class.value,
                )
                await work.audit(TenantScope(claimed.workspace_id)).append(
                    actor_type="system",
                    action=TOOL_REFUSED_ACTION,
                    resource_type="dispatch",
                    resource_id=claimed.id,
                    metadata={
                        "tool": decision.tool_name,
                        "refusal": decision.refusal.value,
                        "reason": decision.reason,
                        "effect": decision.effect.value if decision.effect else None,
                        "connection_id": (
                            str(decision.connection_id) if decision.connection_id else None
                        ),
                        "dispatch_class": claimed.side_effect_class.value,
                        "agent_id": str(agent_id),
                        # `audit_log` carries only `workspace_id`, so without
                        # this a refusal cannot be attributed to a project
                        # without joining `workflow_executions`.
                        "project_id": str(claimed.project_id),
                        "execution_id": str(claimed.execution_id),
                        "step_key": claimed.step_key,
                        "attempt": claimed.attempt,
                    },
                )
        return decision

    async def decide_all(
        self, claimed: ClaimedDispatch, *, agent_id: UUID, tool_names: Sequence[str]
    ) -> tuple[ToolAuthorization, ...]:
        """One decision per call the model made, in the order it made them.

        Not deduplicated. A model that asks for the same tool twice made two
        calls, and an executor would have to answer both; collapsing them
        here would make this function's output a worse description of what
        happened than the input it was given.

        Bounded, though: past `MAX_TOOL_CALLS_PER_TURN` the calls are refused
        without a read. The count is the model's to choose and each decision
        costs a transaction, so the answer to a thousand of them is one
        refusal each and no questions asked.
        """
        decisions: list[ToolAuthorization] = []
        for index, name in enumerate(tool_names):
            if index >= MAX_TOOL_CALLS_PER_TURN:
                decisions.append(
                    ToolAuthorization(
                        tool_name=name[:MAX_TOOL_NAME_LENGTH],
                        allowed=False,
                        refusal=ToolRefusal.TOO_MANY_CALLS,
                        reason=(
                            f"more than {MAX_TOOL_CALLS_PER_TURN} tool calls were asked "
                            "for in one turn"
                        ),
                    )
                )
                continue
            decisions.append(await self.decide(claimed, agent_id=agent_id, tool_name=name))
        return tuple(decisions)
