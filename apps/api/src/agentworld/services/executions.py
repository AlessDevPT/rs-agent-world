"""Publishing a workflow, starting a run, and applying what `advance` decided.

Three responsibilities, and the third is the one the architecture is built
around.

**Publish** freezes a draft. It refuses an unpublishable one with the
validation findings rather than a boolean, and it writes the graph *before*
setting `published_at`, because migration 0018's trigger refuses an insert
into a published version's tables - including the publish's own.

**Start** creates an execution bound to that frozen version, seeds one step
row per step, and calls `advance` for the first time.

**Apply** is the transactional outbox, and the shape of it is the whole
design:

```
BEGIN
  SELECT ... FROM workflow_executions WHERE id = :id FOR UPDATE
  decisions = advance(definition, state)        -- pure, no I/O
  for each decision:
      INSERT INTO events          (the decision, as a fact)      -- replayed
      UPDATE execution_steps/...  (fold the decision into state)  -- rebuilt
      INSERT INTO dispatches      (the intent, as work to do)     -- NEVER replayed
COMMIT
```

Two properties fall out, and both are tested rather than asserted. The three
writes commit together, so there is no state claiming a step was dispatched
with nothing to dispatch it, and no dispatch for a step whose state rolled
back. And replaying the event log reproduces the state while creating no
work, because appending to `dispatches` is not something a reducer can do -
`MutationTarget` has no member for it.

`advance` is called in-process here, as Q4 decided. It imports no database,
no provider and no framework, so running it inside this transaction costs a
function call and keeps one code path rather than two.
"""

from __future__ import annotations

import datetime as dt
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any
from uuid import UUID, uuid4

from agentworld.domain.entities import ExecutionStep
from agentworld.domain.enums import ExecutionStatus, InitiatorKind, StepKind
from agentworld.domain.errors import (
    ConflictError,
    NotFoundError,
    ValidationFailedError,
    WorkflowNotPublishableError,
)
from agentworld.domain.orchestration import (
    CompleteExecution,
    CompleteStep,
    Decision,
    DispatchStep,
    FailExecution,
    SkipStep,
    ValidationReport,
    WorkflowDefinition,
    advance,
    validate,
)
from agentworld.domain.policy import Action, Resource, authorize
from agentworld.domain.principals import UserPrincipal
from agentworld.domain.protocol import PROTOCOL_VERSION, parse_envelope
from agentworld.domain.reducers import fold
from agentworld.infra.logging import get_logger
from agentworld.repositories.base import TenantScope
from agentworld.repositories.unit_of_work import UnitOfWork, UnitOfWorkFactory
from agentworld.services import audit
from agentworld.services.context import CallContext
from agentworld.services.definitions import (
    _append_definition_event,
    _reserve_definition_seq,
    definition_for_execution,
    facts_and_effects,
    not_a_test_harness,
    not_archived,
)

log = get_logger(__name__)

#: Step kinds a published version may contain in this release. `tool_call` is
#: absent and `workflow_steps.tool_call_needs_tool` is why: that check
#: constraint requires a `tool_id`, and there is no `tools` table until
#: Phase 6, so there is no row for it to name. Refusing at publish is the
#: honest answer - the alternative is inventing an id that a later foreign
#: key will not recognise.
PUBLISHABLE_KINDS: frozenset[StepKind] = frozenset(
    {StepKind.AGENT_TASK, StepKind.CONDITION, StepKind.TRANSFORM}
)


@dataclass(frozen=True, slots=True)
class Applied:
    """What one decide-and-apply round did."""

    decisions: tuple[Decision, ...]
    dispatches: tuple[UUID, ...]

    @property
    def made_progress(self) -> bool:
        return bool(self.decisions)


@dataclass(frozen=True, slots=True)
class AgentExecutions:
    """One agent's executions, and which of them are its test harness.

    Two values rather than a flag per row, because the harness fact is one
    query for the whole page and attaching it row by row would either mean
    a second query per row or a joined shape every other execution reader
    would then have to ignore.

    `harness_ids` is a subset of the ids in `rows`. An execution absent from
    it is not a harness run, which is the right default: `test_for_agent_id`
    being NULL is what "a person drew this workflow" looks like.
    """

    rows: Sequence[Any]
    harness_ids: frozenset[UUID]

    def is_harness(self, execution_id: UUID) -> bool:
        return execution_id in self.harness_ids


@dataclass(frozen=True, slots=True)
class Cancellation:
    """What cancelling an execution stopped, and what it could not stop."""

    previous_status: ExecutionStatus
    #: Queued dispatches dropped. These had not started.
    cancelled_dispatches: int
    #: Dispatches a worker already holds. Their calls may be on the wire, so
    #: they settle when they report or their lease expires - nothing here can
    #: recall them.
    in_flight_dispatches: int

    @property
    def cancelling(self) -> bool:
        """True while work is still in flight.

        The distinction the specification insists on: an execution with a
        leased dispatch is *cancelling*, not cancelled, and a UI that says
        otherwise is claiming something it cannot know.
        """
        return self.in_flight_dispatches > 0


class ExecutionService:
    def __init__(self, factory: UnitOfWorkFactory) -> None:
        self._factory = factory

    # ----------------------------------------------------------- publishing ---

    async def publish(
        self,
        principal: UserPrincipal,
        context: CallContext,
        project_id: UUID,
        workflow_id: UUID,
    ) -> tuple[UUID, dt.datetime]:
        """Freeze the current draft, or refuse with the reasons.

        **The public verb**, and the one that refuses an agent's test
        harness. A harness is published by `agent.test` and by nothing else,
        so a caller holding its id - which is not secret: the workflow is
        readable, its draft is readable, and an execution names it - must
        not be able to freeze that draft, move the pointer and open a third
        version behind it. `publish_test_harness` is how the test itself
        publishes.

        The refusal carries the findings, because "no" on its own is useless
        to the person who has to fix it - the same reason `validate` returns
        a report rather than a boolean.
        """
        return await self._publish(principal, context, project_id, workflow_id, refuse_harness=True)

    async def publish_test_harness(
        self,
        principal: UserPrincipal,
        context: CallContext,
        project_id: UUID,
        workflow_id: UUID,
    ) -> tuple[UUID, dt.datetime]:
        """`agent.test`'s publish, and nothing else's.

        The same body as `publish` with the harness refusal lifted, and not
        a second publish path: one implementation, one transaction, one
        `workflow.publish` audit row, one set of validation findings. A
        method rather than an argument on `publish`, because a parameter is
        something a request body might one day be allowed to reach, while
        this name is reachable only by code holding the service -
        `AgentTestService` is its only caller in `src/`, and nothing in the
        API layer mentions it.

        Authorization is unchanged and not relaxed: `_publish` checks
        `workflow.publish` for this caller exactly as it does for anybody
        pressing Publish on a workflow they drew.
        """
        return await self._publish(
            principal, context, project_id, workflow_id, refuse_harness=False
        )

    async def _publish(
        self,
        principal: UserPrincipal,
        context: CallContext,
        project_id: UUID,
        workflow_id: UUID,
        *,
        refuse_harness: bool,
    ) -> tuple[UUID, dt.datetime]:
        """Freeze the current draft. The body both entry points share."""
        async with self._factory.begin(visible_workspaces=set(principal.memberships)) as work:
            workspace_id = await _workspace_of(work, project_id)
            authorize(principal, Action.WORKFLOW_PUBLISH, Resource(workspace_id))
            scope = TenantScope(workspace_id, project_id)
            workflows = work.workflows(scope)

            workflow = await workflows.get(workflow_id, include_archived=True)
            if workflow is None:
                raise NotFoundError("Workflow not found", workflow_id=str(workflow_id))
            if refuse_harness:
                # After `authorize`, so a caller who may not publish here
                # learns nothing about what this workflow is; inside the
                # transaction that read the row, so the marker cannot change
                # between the check and the freeze. Both are `save_draft`'s
                # arrangement, which is the point - this is the same refusal.
                not_a_test_harness(workflow, doing="published")
            # Whoever is calling: an archived workflow is not publishable,
            # and `agent.test` cannot reach an archived harness because a
            # harness cannot be archived at all.
            not_archived(workflow, kind="workflow", doing="published")
            draft = await workflows.draft_of(workflow_id)
            if draft is None:
                raise ConflictError(
                    "This workflow has no draft to publish", workflow_id=str(workflow_id)
                )

            facts, effects, approvers = await facts_and_effects(work, scope, workspace_id)
            definition = definition_for_execution(draft, facts, effects, approvers)
            report = _validated(definition)

            agent_ids = {
                agent.agent_key: agent.id
                for agent in await work.agents(scope).list_all()
                if not agent.is_archived
            }
            steps = [
                {
                    "step_key": step.step_key,
                    "name": step.step_key,
                    "kind": step.kind,
                    "agent_id": agent_ids.get(step.agent_key or ""),
                    "input_mapping": dict(step.input_mapping),
                    "config": {"condition": step.condition} if step.condition else {},
                    # A projection of the graph, which stays the authority
                    # (`_definition_of` reads it, and 0018 makes both
                    # immutable once published). Written so the frozen row
                    # cannot say something the validated definition did not,
                    # and `validate` has already refused anything but `fail`.
                    "on_failure": step.on_failure,
                }
                for step in definition.steps
            ]
            edges = [
                {
                    "from_step": edge.from_step,
                    "to_step": edge.to_step,
                    "condition": edge.condition,
                }
                for edge in definition.edges
            ]
            # P13's fourteenth producer, and the last of the inventory.
            # Publishing emits `definition.workflow.updated` because publishing
            # *is* moving `workflows.current_version_id` - the column the API
            # view carries and each version's `is_current` reads - so a client
            # holding a workflow has gone stale and `workflow.updated` is
            # already the frame that tells it to refetch.
            #
            # Cursor first, and after every refusal: the 404, the harness
            # check, `not_archived`, the missing draft and `_validated` are all
            # resolved above, and the step and edge assembly below them is
            # pure. So a caller refused for any reason takes no lock.
            #
            # **Not for a harness.** P13 §5 excludes the harness writer because
            # `WorkflowRepository.list_all` filters `test_for_agent_id IS NULL`:
            # a harness is in no listing a client subscribes to, so a delta for
            # one would describe a change to a collection nobody holds. P13 §5
            # argues that about the *creation* of a harness and does not reach
            # its publication, which `agent.test` performs through
            # `publish_test_harness` - but the reason transfers intact, because
            # it is about the entity and not about the writer.
            #
            # That publication is conditional and normally happens **once per
            # agent**: `AgentTestService._harness` returns
            # `harness.current_version_id is None` as its publish-first
            # predicate, so the first test publishes and every later test is a
            # run, not a republish. It can recur only if an earlier publish
            # failed and left no version pointer. So this is not a volume
            # argument - it rests on the listing and nothing else.
            #
            # The discriminator is the row, not `refuse_harness`: that argument
            # says which entry point was used, while this asks what the
            # workflow is. They agree whenever `refuse_harness` is true, since
            # `not_a_test_harness` has already raised by then.
            seq = None if workflow.is_test_harness else await _reserve_definition_seq(work, scope)

            published_at = await workflows.publish(
                workflow_id, version_id=draft.id, steps=steps, edges=edges
            )
            await workflows.next_draft(workflow_id, after=draft.version)

            # One event for the whole publish. P13 §2: the two calls above
            # insert the steps and edges, set `published_at` and move the
            # pointer, and that is one act a client experiences once - counting
            # the internal writes would spend several cursor positions on it.
            if seq is not None:
                await _append_definition_event(
                    work,
                    scope,
                    seq=seq,
                    entity="workflow",
                    entity_id=workflow_id,
                    operation="updated",
                )

            await audit.record(
                work,
                principal,
                context,
                workspace_id=workspace_id,
                action="workflow.publish",
                resource_type="workflow",
                resource_id=workflow_id,
                metadata={
                    "version": draft.version,
                    "steps": len(steps),
                    "warnings": sorted({f.code.value for f in report.findings}),
                },
            )
            return draft.id, published_at

    # -------------------------------------------------------------- starting ---

    async def start(
        self,
        principal: UserPrincipal,
        context: CallContext,
        project_id: UUID,
        workflow_id: UUID,
        *,
        inputs: Mapping[str, Any] | None = None,
        idempotency_key: str | None = None,
    ) -> UUID:
        """Run the version the workflow names, unless it is a test harness.

        **The public verb.** Running a harness from here would produce an
        execution of a workflow nobody drew, outside the four actions
        `agent.test` records and with no `agent.test` row to say who asked
        for it - and it would do it on the version a test published, which
        is the one thing about a harness a person is not meant to drive.
        `start_test_harness` is how the test itself runs.

        What runs, and whose authority it carries, is `_start`'s docstring.
        """
        return await self._start(
            principal,
            context,
            project_id,
            workflow_id,
            inputs=inputs,
            idempotency_key=idempotency_key,
            refuse_harness=True,
        )

    async def start_test_harness(
        self,
        principal: UserPrincipal,
        context: CallContext,
        project_id: UUID,
        workflow_id: UUID,
        *,
        inputs: Mapping[str, Any] | None = None,
    ) -> UUID:
        """`agent.test`'s run, and nothing else's.

        The same body as `start` with the harness refusal lifted: the same
        version resolution, the same `workflow.run` audit row, the same
        `advance_once` afterwards. There is no test execution path, and this
        method is why there does not need to be one.

        No `idempotency_key`. `agent.test` has never passed one, and a
        parameter no caller uses is a parameter whose behaviour nothing
        checks; the ordinary `start` still has it for the run route.
        """
        return await self._start(
            principal,
            context,
            project_id,
            workflow_id,
            inputs=inputs,
            idempotency_key=None,
            refuse_harness=False,
        )

    async def _start(
        self,
        principal: UserPrincipal,
        context: CallContext,
        project_id: UUID,
        workflow_id: UUID,
        *,
        inputs: Mapping[str, Any] | None,
        idempotency_key: str | None,
        refuse_harness: bool,
    ) -> UUID:
        """Create an execution of the version the workflow names, and advance it.

        The body both entry points share.

        **The version comes from `workflows.current_version_id`.** This used
        to re-derive it with `ORDER BY version DESC` over the published rows,
        which is the same answer by construction - `publish` moves the
        pointer in the transaction that freezes the version - and one answer
        too many. Two ways to compute the same fact do not stay the same: the
        column is what the schema's composite foreign key constrains, what
        `GET /workflows` reports to a client, and what a trigger will read
        when Phase 7 fires one, so a run that resolved it any other way would
        be the one reader with its own opinion.

        The initiator is this user, written once and never recomputed. A
        `system` initiator comes from a trigger and arrives in Phase 7; there
        is no path here by which an execution borrows an account's authority
        after the fact.
        """
        async with self._factory.begin(visible_workspaces=set(principal.memberships)) as work:
            workspace_id = await _workspace_of(work, project_id)
            authorize(principal, Action.WORKFLOW_RUN, Resource(workspace_id))
            scope = TenantScope(workspace_id, project_id)

            workflow = await work.workflows(scope).get(workflow_id, include_archived=True)
            if workflow is None:
                raise NotFoundError("Workflow not found", workflow_id=str(workflow_id))
            if refuse_harness:
                # Before the published-version check, so that refusing a
                # harness does not depend on whether a test has ever run it:
                # the answer is the same for a harness with no pointer and
                # one with three published versions behind it.
                not_a_test_harness(workflow, doing="run")
            # Also before it, and for everybody: "this is archived, restore
            # it" is the answer whether or not it ever published a version.
            not_archived(workflow, kind="workflow", doing="run")
            if workflow.current_version_id is None:
                # NULL has one meaning here and has had it since migration
                # 0008: nothing has been published. The message and the 409
                # are unchanged, because the case is unchanged - only where
                # the answer is read from.
                raise ConflictError(
                    "This workflow has no published version to run",
                    workflow_id=str(workflow_id),
                )
            # Named, and verified rather than trusted. `published_version_by_id`
            # asks for the version *of this workflow* that is published, so a
            # pointer at a draft - which the composite foreign key permits,
            # since it constrains which workflow a version belongs to and not
            # whether it was ever frozen - comes back as None here instead of
            # as a graph to execute. A 409 for it: the row is inconsistent
            # with the lifecycle, not absent, and a workflow somebody can see
            # in a listing must not answer a run with a 500.
            version = await work.workflows(scope).published_version_by_id(
                workflow_id, version_id=workflow.current_version_id
            )
            if version is None:
                raise ConflictError(
                    "The version this workflow names is not published and cannot be run",
                    workflow_id=str(workflow_id),
                    workflow_version_id=str(workflow.current_version_id),
                )

            executions = work.executions(scope)
            if idempotency_key is not None:
                existing = await executions.by_idempotency_key(idempotency_key)
                if existing is not None:
                    # A trigger firing twice yields one execution. Returning
                    # the first is what makes the key useful rather than an
                    # error the caller has to interpret.
                    return existing

            execution_id = await executions.create(
                workflow_id=workflow_id,
                workflow_version_id=version.id,
                initiator_kind=InitiatorKind.USER,
                initiator_label=principal.email,
                initiator_user_id=principal.user_id,
                inputs=inputs,
                idempotency_key=idempotency_key,
            )
            await executions.seed_steps(execution_id, version.id)

            await _append(
                work,
                scope,
                event_type="workflow.execution_started",
                subject={"kind": "workflow_execution", "ref": str(execution_id)},
                payload={"workflow_id": str(workflow_id), "version": version.version},
                dedup_key=f"exec:{execution_id}:started",
                occurred_at=_now(),
            )
            await audit.record(
                work,
                principal,
                context,
                workspace_id=workspace_id,
                action="workflow.run",
                resource_type="workflow_execution",
                resource_id=execution_id,
                metadata={"workflow_id": str(workflow_id), "version": version.version},
            )

        # A separate transaction, deliberately. The execution exists and is
        # recorded whatever the first round of decisions does, so a graph
        # that fails immediately still leaves an execution a user can look
        # at rather than a 500 and nothing.
        await self.advance_once(project_id, execution_id, visible={workspace_id})
        return execution_id

    async def cancel(
        self,
        principal: UserPrincipal,
        context: CallContext,
        project_id: UUID,
        execution_id: UUID,
    ) -> Cancellation:
        """Stop an execution: no new work, and the queued work dropped.

        **The status is not written here.** `workflow.execution_cancelled` is
        appended and the reducer's `_EXECUTION_STATUS` maps it to
        `cancelled`, stamping `finished_at` because the status is not live.
        That is the same arrangement `start` uses, and the reason is the one
        in `advance_once`: one writer per field, because two is how the two
        disagree.

        **`advance()` needed no change for this.** It already returns no
        decisions when `state.status` is not live, so a cancelled execution
        cannot be advanced even by a reaper or a late worker report. The
        cancellation is enforced by the state machine rather than by
        remembering to check a flag at each call site.

        **Queued work is cancelled; in-flight work is asked to stop.** The
        count of leased dispatches comes back in the result so the caller can
        say *cancelling* until they report. A request already on the wire
        cannot be recalled, and claiming otherwise would be a lie the UI
        repeats.

        Under the execution's lock, so a cancel and an `advance_once` cannot
        interleave and leave a dispatch created after the cancellation.
        """
        async with self._factory.begin(visible_workspaces=set(principal.memberships)) as work:
            workspace_id = await _workspace_of(work, project_id)
            authorize(principal, Action.EXECUTION_CANCEL, Resource(workspace_id))
            scope = TenantScope(workspace_id, project_id)
            executions = work.executions(scope)

            if await executions.lock(execution_id) is None:
                raise NotFoundError("Execution not found", execution_id=str(execution_id))
            header = await executions.header(execution_id)
            if header is None:  # pragma: no cover - the lock proved it
                raise NotFoundError("Execution not found", execution_id=str(execution_id))

            status = ExecutionStatus(header.status)
            if not status.is_live:
                # Already over. Refused rather than treated as a no-op,
                # because "cancel" on a completed execution is a caller who
                # believes something is still running, and silence would
                # leave them believing it.
                raise ConflictError(
                    f"This execution is already {status.value}",
                    execution_id=str(execution_id),
                    status=status.value,
                )

            cancelled, in_flight = await work.dispatch_claims(scope).cancel_pending(execution_id)
            await _append(
                work,
                scope,
                event_type="workflow.execution_cancelled",
                subject={"kind": "workflow_execution", "ref": str(execution_id)},
                payload={"cancelled_dispatches": cancelled, "in_flight_dispatches": in_flight},
                dedup_key=f"exec:{execution_id}:cancelled",
                occurred_at=_now(),
            )
            await audit.record(
                work,
                principal,
                context,
                workspace_id=workspace_id,
                action="execution.cancel",
                resource_type="workflow_execution",
                resource_id=execution_id,
                metadata={
                    "previous_status": status.value,
                    "cancelled_dispatches": cancelled,
                    "in_flight_dispatches": in_flight,
                },
            )

        return Cancellation(
            previous_status=status,
            cancelled_dispatches=cancelled,
            in_flight_dispatches=in_flight,
        )

    # -------------------------------------------------------------- applying ---

    async def advance_once(
        self, project_id: UUID, execution_id: UUID, *, visible: set[UUID]
    ) -> Applied:
        """Decide and apply, in one transaction, under the execution's lock.

        Takes no principal. The authority for this work was decided when the
        execution was started and is recorded immutably on the row; a caller
        that could pass a principal here would be a caller that could change
        whose authority a running execution uses. The reaper and the step
        runner call this with no user at all.
        """
        async with self._factory.begin(visible_workspaces=visible) as work:
            workspace_id = next(iter(visible))
            scope = TenantScope(workspace_id, project_id)
            executions = work.executions(scope)

            if await executions.lock(execution_id) is None:
                raise NotFoundError("Execution not found", execution_id=str(execution_id))
            header = await executions.header(execution_id)
            state = await executions.state_of(execution_id, now=_now())
            if header is None or state is None:  # pragma: no cover - the lock proved it
                raise NotFoundError("Execution not found", execution_id=str(execution_id))

            definition = await _definition_of(work, scope, workspace_id, header)
            decisions = advance(definition, state)
            if not decisions:
                return Applied(decisions=(), dispatches=())

            dispatched: list[UUID] = []
            for decision in decisions:
                dispatch_id = await self._apply(
                    work, scope, execution_id=execution_id, decision=decision
                )
                if dispatch_id is not None:
                    dispatched.append(dispatch_id)

            # No status write here. `start` appends `workflow.execution_started`
            # and folding it already sets `running` - the reducer's
            # `_EXECUTION_STATUS` maps it. A second writer would be a second
            # opinion about the same field, which is the arrangement
            # `StepStatus`'s docstring warns about: one writer per field,
            # because two is how the two disagree. The non-vacuity pass found
            # this - removing the write failed no test, because the fold had
            # already done it.
            return Applied(decisions=decisions, dispatches=tuple(dispatched))

    async def _apply(
        self,
        work: UnitOfWork,
        scope: TenantScope,
        *,
        execution_id: UUID,
        decision: Decision,
    ) -> UUID | None:
        """One decision: an event, its fold, and - for a dispatch - a row.

        The event is written first and the dispatch last, which matters only
        if the transaction is torn: it is not, so the order is a reading
        convenience rather than a guarantee. The guarantee is the
        transaction.
        """
        event = _event_for(execution_id, decision)
        await _append(work, scope, **event)

        if not isinstance(decision, DispatchStep):
            return None

        executions = work.executions(scope)
        step_id = await executions.step_id(execution_id, decision.step_key, decision.attempt)
        if step_id is None:
            # The step row is seeded at start, so this means the graph and
            # the execution disagree - a version edited underneath a run,
            # which the version's immutability should make impossible.
            raise ConflictError(
                "The execution has no step row for this decision",
                step_key=decision.step_key,
            )
        return await work.dispatches(scope).create(
            execution_id=execution_id,
            execution_step_id=step_id,
            kind=decision.kind,
            side_effect_class=decision.side_effect_class,
            instruction=decision.instruction,
            attempt=decision.attempt,
        )

    # ----------------------------------------------------------------- reads ---

    async def get(self, principal: UserPrincipal, project_id: UUID, execution_id: UUID) -> Any:
        async with self._factory.begin(visible_workspaces=set(principal.memberships)) as work:
            workspace_id = await _workspace_of(work, project_id)
            authorize(principal, Action.EXECUTION_READ, Resource(workspace_id))
            header = await work.executions(TenantScope(workspace_id, project_id)).header(
                execution_id
            )
            if header is None:
                raise NotFoundError("Execution not found", execution_id=str(execution_id))
            return header

    async def steps(
        self, principal: UserPrincipal, project_id: UUID, execution_id: UUID
    ) -> Sequence[ExecutionStep]:
        """What one execution's steps did.

        Beside `get` rather than inside it. `get` answers "what is this
        execution?", which is what starting one returns and what every list
        row shows; this answers "what did it do?". They are separate reads
        because they are separate questions, and because the execution
        document is the same wherever it is served from - a field present on
        one route and absent on the others would break that, which three
        tests say in as many words.

        The same `EXECUTION_READ` the header has always needed: the steps of
        an execution are not a separate thing to be allowed, they are what
        the execution is.

        The header is read first and discarded. That is the 404: without it
        an unknown execution would answer `[]`, which says "this execution
        ran nothing" to a caller who is not entitled to know it exists.
        """
        async with self._factory.begin(visible_workspaces=set(principal.memberships)) as work:
            workspace_id = await _workspace_of(work, project_id)
            authorize(principal, Action.EXECUTION_READ, Resource(workspace_id))
            executions = work.executions(TenantScope(workspace_id, project_id))
            if await executions.header(execution_id) is None:
                # The same refusal `get` gives, for the same reason: a
                # project the caller cannot see has no rows to find, so this
                # cannot confirm that someone else's execution exists.
                raise NotFoundError("Execution not found", execution_id=str(execution_id))
            return await executions.steps(execution_id)

    async def list_in(self, principal: UserPrincipal, project_id: UUID) -> Sequence[Any]:
        async with self._factory.begin(visible_workspaces=set(principal.memberships)) as work:
            workspace_id = await _workspace_of(work, project_id)
            authorize(principal, Action.EXECUTION_READ, Resource(workspace_id))
            return await work.executions(TenantScope(workspace_id, project_id)).list_in_project()

    async def list_for_workflow(
        self, principal: UserPrincipal, project_id: UUID, workflow_id: UUID
    ) -> Sequence[Any]:
        """One workflow's executions, newest first.

        Two permissions, in this order, for the two things this reads. Both
        are `viewer` today, so nobody is refused who could ask the two
        questions separately; checking both is what keeps that true if
        either ever stops being `viewer`, and it is the arrangement
        `compile_delegation` uses for the same reason.

        The workflow is resolved for its own sake rather than trusted as a
        filter. A workflow id from another project would otherwise come back
        as an empty list - "this has never run" - about a workflow the
        caller may not read at all. Archived and harness workflows are
        included: their runs happened, and a client reading history has more
        reason to ask about them, not less.
        """
        async with self._factory.begin(visible_workspaces=set(principal.memberships)) as work:
            workspace_id = await _workspace_of(work, project_id)
            resource = Resource(workspace_id)
            authorize(principal, Action.WORKFLOW_READ, resource)
            authorize(principal, Action.EXECUTION_READ, resource)
            scope = TenantScope(workspace_id, project_id)
            if await work.workflows(scope).get(workflow_id, include_archived=True) is None:
                raise NotFoundError("Workflow not found", workflow_id=str(workflow_id))
            return await work.executions(scope).list_for_workflow(workflow_id)

    async def list_for_agent(
        self, principal: UserPrincipal, project_id: UUID, agent_id: UUID, *, limit: int = 50
    ) -> AgentExecutions:
        """The executions this agent took part in, newest first.

        Two permissions, in this order, for the two things this reads -
        `agent.read` to name the agent and `execution.read` to see what it
        did. Both are `viewer` today, so nobody is refused who could ask the
        two questions separately; checking both is what keeps that true if
        either ever stops being `viewer`, and it is the arrangement
        `list_for_workflow` and `compile_delegation` use for the same
        reason.

        Not `agent.read_runs`. These are AgentWorld's own records of work it
        drove, not the agent's report of work it did elsewhere, and reading
        them is the same act as reading any other execution - which is why
        the permission is the one that already governs that, rather than a
        new action for the same rows reached by a different path.

        The agent is resolved for its own sake rather than trusted as a
        filter, as the workflow is in `list_for_workflow`: an id from
        another project would otherwise come back as an empty list about an
        agent the caller may not read at all. Archived agents are included,
        because an archived agent's executions are exactly what someone
        asking about an archived agent wants.

        Harness executions are included and labelled, not filtered. An
        agent's executions are mostly its tests, so leaving them out would
        empty the list for most agents and leaving them unmarked would
        present a test as production work; the label is read from
        `workflows.test_for_agent_id`, which is the same fact
        `WorkflowView.is_test_harness` reports.
        """
        async with self._factory.begin(visible_workspaces=set(principal.memberships)) as work:
            workspace_id = await _workspace_of(work, project_id)
            resource = Resource(workspace_id)
            authorize(principal, Action.AGENT_READ, resource)
            authorize(principal, Action.EXECUTION_READ, resource)
            scope = TenantScope(workspace_id, project_id)
            if await work.agents(scope).get(agent_id, include_archived=True) is None:
                raise NotFoundError("Agent not found", agent_id=str(agent_id))
            executions = work.executions(scope)
            rows = await executions.list_for_agent(agent_id, limit=limit)
            harness_ids = await executions.harness_executions([row.id for row in rows])
            return AgentExecutions(rows=rows, harness_ids=harness_ids)


# ----------------------------------------------------------------- helpers ---


def _now() -> dt.datetime:
    """The one clock read in this file.

    Passed into `ExecutionState` and onto every event's `occurred_at`, so
    everything below it is a function of its argument. `advance` reads no
    clock at all, which `test_nothing_in_the_module_reads_a_clock` asserts.
    """
    return dt.datetime.now(dt.UTC)


def _validated(definition: WorkflowDefinition) -> ValidationReport:
    """Refuse an unpublishable draft, and one this release cannot freeze."""
    report = validate(definition)
    if not report.publishable:
        raise WorkflowNotPublishableError(
            "This workflow cannot be published yet",
            findings=[
                {"pointer": f.pointer, "code": f.code.value, "detail": f.detail}
                for f in report.findings
            ],
        )
    unsupported = sorted(
        {step.kind.value for step in definition.steps if step.kind not in PUBLISHABLE_KINDS}
    )
    if unsupported:
        raise ValidationFailedError(
            "This release cannot publish a workflow containing "
            + ", ".join(f"'{kind}'" for kind in unsupported)
            + " steps",
            kinds=unsupported,
        )
    return report


async def _definition_of(
    work: UnitOfWork, scope: TenantScope, workspace_id: UUID, header: Any
) -> WorkflowDefinition:
    """The execution's own frozen graph, plus the facts that can have changed.

    **The version comes off the execution, not off the workflow.** This read
    used to ask for the newest published version of `header.workflow_id`,
    which is the same row right up to the moment somebody publishes again -
    and then is not. A run bound to version 1 was decided from version 2's
    graph: silently, when the new graph kept its step keys and changed only
    an expression, and fatally when it renamed one, because `_apply` then
    finds no `execution_steps` row and the execution is stranded `running`
    for every sweep the reconciler makes. `header.workflow_version_id` is
    written once by `start` and never recomputed, so it is the only honest
    source for the graph a running execution means.

    The graph is immutable; the agents it names are not. An agent archived
    or switched to `observed` after publish makes the version unrunnable, and
    `advance` is given current facts precisely so it notices - which is why
    its validate gate runs at decision time rather than being trusted from
    publish. That is unchanged: instructions and model profiles are still
    resolved live, at dispatch, by the step runner.
    """
    version = await work.workflows(scope).published_version_by_id(
        header.workflow_id, version_id=header.workflow_version_id
    )
    if version is None:  # pragma: no cover - the row's foreign key is RESTRICT
        raise NotFoundError("The executed version is gone", execution_id=str(header.id))
    facts, effects, approvers = await facts_and_effects(work, scope, workspace_id)
    return definition_for_execution(version, facts, effects, approvers)


def _event_for(execution_id: UUID, decision: Decision) -> dict[str, Any]:
    """The event that records one decision.

    `dedup_key` is deterministic - execution, step, decision, attempt - and
    that is load-bearing rather than tidy: two advancers racing produce the
    same key, so the loser's append violates the per-project dedup index and
    its whole transaction rolls back. The dispatch's own unique constraint is
    the second line of the same defence.
    """
    occurred_at = _now()
    execution_subject = {"kind": "workflow_execution", "ref": str(execution_id)}

    match decision:
        case DispatchStep():
            return {
                "event_type": "workflow.step_dispatched",
                "subject": _step_subject(execution_id, decision.step_key),
                "correlation": {"execution_ref": str(execution_id)},
                "payload": {
                    "attempt": decision.attempt,
                    "dispatch_kind": decision.kind.value,
                    "side_effect_class": decision.side_effect_class.value,
                },
                "dedup_key": (
                    f"exec:{execution_id}:{decision.step_key}:dispatched:{decision.attempt}"
                ),
                "occurred_at": occurred_at,
            }
        case CompleteStep():
            return {
                "event_type": "workflow.step_succeeded",
                "subject": _step_subject(execution_id, decision.step_key),
                "correlation": {"execution_ref": str(execution_id)},
                "payload": {"output": dict(decision.output)},
                "dedup_key": f"exec:{execution_id}:{decision.step_key}:succeeded:0",
                "occurred_at": occurred_at,
            }
        case SkipStep():
            return {
                "event_type": "workflow.step_skipped",
                "subject": _step_subject(execution_id, decision.step_key),
                "correlation": {"execution_ref": str(execution_id)},
                "payload": {"reason": decision.reason},
                "dedup_key": f"exec:{execution_id}:{decision.step_key}:skipped:0",
                "occurred_at": occurred_at,
            }
        case FailExecution():
            return {
                "event_type": "workflow.execution_failed",
                "subject": execution_subject,
                "correlation": {"execution_ref": str(execution_id)},
                "payload": {"error": {"code": "execution_failed", "message": decision.reason}},
                "dedup_key": f"exec:{execution_id}:failed",
                "occurred_at": occurred_at,
            }
        case CompleteExecution():
            return {
                "event_type": "workflow.execution_completed",
                "subject": execution_subject,
                "correlation": {"execution_ref": str(execution_id)},
                "payload": {"output": dict(decision.output)},
                "dedup_key": f"exec:{execution_id}:completed",
                "occurred_at": occurred_at,
            }
        case _:  # pragma: no cover - `Decision` is a closed union
            raise ValidationFailedError(f"No event is defined for {type(decision).__name__}")


def _step_subject(execution_id: UUID, step_key: str) -> dict[str, str]:
    return {"kind": "execution_step", "ref": f"{execution_id}:{step_key}"}


async def _append(
    work: UnitOfWork,
    scope: TenantScope,
    *,
    event_type: str,
    subject: Mapping[str, str],
    dedup_key: str,
    occurred_at: dt.datetime,
    payload: Mapping[str, Any] | None = None,
    correlation: Mapping[str, Any] | None = None,
) -> UUID:
    """Append one orchestrator event and fold it, in the caller's transaction.

    The same three lines as `test_folding_a_workflow_trace_creates_no_dispatches`,
    which was written against this path before it existed. Folding is what
    moves the derived state; it cannot write a dispatch, because
    `MutationTarget` has no member for one.
    """
    events = work.events(scope)
    derived = work.derived(scope)
    envelope = parse_envelope(
        {
            "event_id": str(uuid4()),
            "dedup_key": dedup_key,
            "type": event_type,
            "protocol_version": PROTOCOL_VERSION,
            "occurred_at": occurred_at.isoformat(),
            "subject": dict(subject),
            "correlation": dict(correlation or {}),
            "payload": dict(payload or {}),
        }
    )
    event_id = await events.append(
        envelope, seq=await events.next_seq(), refs=await events.resolve(envelope)
    )
    for mutation in fold(envelope):
        await derived.apply(mutation, event_id=event_id)
    return event_id


async def _workspace_of(work: UnitOfWork, project_id: UUID) -> UUID:
    workspace_id = await work.project_lookup.workspace_of(project_id)
    if workspace_id is None:
        raise NotFoundError("Project not found", project_id=str(project_id))
    return workspace_id
