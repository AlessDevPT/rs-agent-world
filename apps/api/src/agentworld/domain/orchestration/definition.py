"""What a workflow is, to anything that reasons about it.

Plain frozen dataclasses, assembled by the service layer from rows and handed
to pure functions. The repository layer has its own SQLAlchemy models and the
API its own pydantic schemas; this is the third definition of "workflow", and
that is the price of `validate` and `advance` being testable with no database
and no network.

One shape is worth explaining. `AgentFacts` carries `granted_tools` as a set
of names rather than a reference to the connections that grant them. The
question validation asks is "can this agent use this tool?", and answering it
from a precomputed set keeps the pure function free of lookups it could not
perform. Assembling that set is the service's job, and it is where tenant
scoping is applied.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Final

from agentworld.domain.enums import AgentInteractionMode, SideEffect, StepKind

#: What a failing step does to its execution when the author said nothing.
#: The same string is `workflow_steps.on_failure`'s server default, and a test
#: asserts the pair rather than trusting that two files agree.
DEFAULT_ON_FAILURE: Final = "fail"

#: The failure policies this release implements. A strict subset of the
#: database's vocabulary - `repositories/models.ON_FAILURE` also knows
#: `continue` and `route`, which P6 defers to Phase 5, where branches give
#: `route` somewhere to go. The column may hold them; `validate` refuses them.
#: The subset relation is asserted by a test rather than written as code,
#: because the import contracts forbid the domain from reading the repository.
SUPPORTED_ON_FAILURE: Final[frozenset[str]] = frozenset({DEFAULT_ON_FAILURE})


@dataclass(frozen=True, slots=True)
class StepDefinition:
    """One node of the graph, as the author configured it."""

    step_key: str
    kind: StepKind
    #: `agent_task` names the agent that does the work.
    agent_key: str | None = None
    #: `tool_call` names the tool, and `agent_task` may name one it is
    #: expected to reach for.
    tool_name: str | None = None
    #: An expression that must be true for this step to run at all.
    condition: str | None = None
    #: Field name -> expression, evaluated against prior outputs.
    input_mapping: Mapping[str, str] = field(default_factory=dict)
    #: Set by the author, or implied by the tool's side effect.
    requires_approval: bool = False
    #: The approval may not be decided by whoever the execution is
    #: attributed to - the four-eyes rule, which can deadlock.
    approval_requires_different_user: bool = False
    #: What a failure of this step does to the execution, **as authored**
    #: rather than as parsed: `validate` can only refuse a policy it can
    #: name, and a policy this release does not implement is exactly the one
    #: worth naming. With `fail` the only supported value, `advance._settle`
    #: ending an execution on any failed step *is*
    #: `02-ORCHESTRATION.md`'s "any failed with on_failure='fail'" - an
    #: invariant rather than a coincidence, which is why `_settle` needs no
    #: policy branch until `continue` has a meaning to branch to.
    on_failure: str = DEFAULT_ON_FAILURE


@dataclass(frozen=True, slots=True)
class EdgeDefinition:
    """A directed edge. `from_step` is None for an entry edge."""

    #: Position in the author's list, so a finding can point at `/edges/4`.
    index: int
    to_step: str
    from_step: str | None = None
    condition: str | None = None


@dataclass(frozen=True, slots=True)
class AgentFacts:
    """What validation needs to know about an agent it cannot look up."""

    agent_key: str
    interaction_mode: AgentInteractionMode
    display_name: str = ""
    #: Tool names this agent can actually reach, from its enabled
    #: connections. Precomputed by the service, which is the layer that can
    #: apply tenant scoping.
    granted_tools: frozenset[str] = frozenset()


@dataclass(frozen=True, slots=True)
class WorkflowDefinition:
    """A draft or a frozen version, in the form the pure functions want."""

    slug: str
    steps: tuple[StepDefinition, ...] = ()
    edges: tuple[EdgeDefinition, ...] = ()
    agents: Mapping[str, AgentFacts] = field(default_factory=dict)
    #: Side effect per tool name, for the "consequential and ungated" check.
    tool_effects: Mapping[str, SideEffect] = field(default_factory=dict)
    #: How many people in this workspace could decide an approval. Used only
    #: for `approval_unsatisfiable`, and supplied rather than counted here
    #: because counting needs the database.
    eligible_approvers: int = 0

    def step(self, step_key: str) -> StepDefinition | None:
        return next((s for s in self.steps if s.step_key == step_key), None)
