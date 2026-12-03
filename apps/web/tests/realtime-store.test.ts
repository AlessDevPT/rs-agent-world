/**
 * What a frame does to `RealtimeState`, and the five things it must not do.
 *
 * The frames here are typed literals rather than parsed strings, so a fixture
 * that drifted from the wire types fails the typecheck instead of quietly
 * becoming an `UnknownFrame` and making a test vacuous. One test at the end
 * goes through `parseFrame` as well, to pin that the two halves compose.
 *
 * The five negatives, each with its own case below, because each one is a
 * plausible implementation that would be wrong: a cursor must not be used to
 * suppress a frame; a snapshot must not delete what it does not mention; a
 * snapshot must not clear steps or the event feed; a duplicate event must be
 * caught by id and not by cursor; and an update must not mutate a state a
 * consumer is still holding.
 */

import { describe, expect, it } from "vitest";

import type { Agent } from "@/lib/api/agents";
import type { Execution } from "@/lib/api/executions";
import {
  parseFrame,
  type AgentUpdatedFrame,
  type Connection,
  type ConnectionDeletedFrame,
  type ConnectionUpdatedFrame,
  type EventFrame,
  type ExecutionUpdatedFrame,
  type RawEvent,
  type SnapshotFrame,
  type StepUpdate,
  type StepUpdatedFrame,
  type Workflow,
  type WorkflowUpdatedFrame,
  type WorldSnapshot,
} from "@/lib/realtime/frames";
import {
  applyFrame,
  applySnapshot,
  EMPTY_STATE,
  RECENT_EVENT_CAPACITY,
  stepsOf,
  type RealtimeState,
} from "@/lib/realtime/store";

// ------------------------------------------------------------- the fixtures ---

const PROJECT = "22222222-2222-4222-8222-222222222222";

function agent(id: string, over: Partial<Agent> = {}): Agent {
  return {
    id,
    project_id: PROJECT,
    agent_key: `agent-${id}`,
    display_name: "Scribe",
    interaction_mode: "managed",
    role: null,
    description: null,
    instructions: null,
    kind: "workshop",
    labels: {},
    model_profile_id: null,
    model_overrides: {},
    dispatch: {},
    heartbeat_ttl_seconds: 60,
    status: "idle",
    status_reason: null,
    capabilities: [],
    current_task_id: null,
    last_heartbeat_at: null,
    archived_at: null,
    liveness: "never_reported",
    seconds_since_heartbeat: null,
    ...over,
  };
}

function workflow(id: string, over: Partial<Workflow> = {}): Workflow {
  return {
    id,
    slug: `wf-${id}`,
    name: "Nightly digest",
    description: null,
    current_version_id: null,
    enabled: true,
    is_test_harness: false,
    test_for_agent_id: null,
    created_at: null,
    archived_at: null,
    ...over,
  };
}

function connection(id: string, over: Partial<Connection> = {}): Connection {
  return {
    id,
    kind: "grant_tool",
    source_kind: "agent",
    source_id: "a",
    target_kind: "tool",
    target_id: "t",
    config: {},
    requires_approval: false,
    enabled: true,
    ...over,
  };
}

function execution(id: string, over: Partial<Execution> = {}): Execution {
  return {
    id,
    workflow_id: "w",
    workflow_version_id: "v",
    status: "running",
    initiator_kind: "user",
    initiator_label: "alex",
    input: {},
    output: null,
    error: null,
    created_at: null,
    started_at: null,
    finished_at: null,
    ...over,
  };
}

function step(executionId: string, stepKey: string, over: Partial<StepUpdate> = {}): StepUpdate {
  return {
    execution_id: executionId,
    step_key: stepKey,
    kind: "agent_task",
    status: "running",
    attempt: 0,
    agent_key: null,
    started_at: null,
    finished_at: null,
    output: null,
    error: null,
    ...over,
  };
}

function rawEvent(id: string, seq: number, over: Partial<RawEvent> = {}): RawEvent {
  return {
    id,
    seq,
    type: "workflow.step_started",
    occurred_at: "2026-12-03T09:00:00Z",
    subject: { kind: "execution_step", ref: "e:draft" },
    correlation: {},
    severity: "info",
    labels: {},
    payload: {},
    payload_withheld: false,
    ...over,
  };
}

const EMPTY_WORLD: WorldSnapshot = { layout: null, placements: [] };

function snapshotFrame(cursor: number, over: Partial<SnapshotFrame["data"]> = {}): SnapshotFrame {
  return {
    type: "snapshot",
    cursor,
    data: {
      agents: [],
      workflows: [],
      connections: [],
      integrations: [],
      executions: [],
      approvals: [],
      world: EMPTY_WORLD,
      ...over,
    },
  };
}

const agentFrame = (cursor: number, data: Agent): AgentUpdatedFrame => ({
  type: "agent.updated",
  cursor,
  data,
});
const workflowFrame = (cursor: number, data: Workflow): WorkflowUpdatedFrame => ({
  type: "workflow.updated",
  cursor,
  data,
});
const connectionFrame = (cursor: number, data: Connection): ConnectionUpdatedFrame => ({
  type: "connection.updated",
  cursor,
  data,
});
const tombstoneFrame = (cursor: number, id: string): ConnectionDeletedFrame => ({
  type: "connection.deleted",
  cursor,
  data: { project_id: PROJECT, entity: "connection", id },
});
const executionFrame = (cursor: number, data: Execution): ExecutionUpdatedFrame => ({
  type: "execution.updated",
  cursor,
  data,
});
const stepFrame = (cursor: number, data: StepUpdate): StepUpdatedFrame => ({
  type: "step.updated",
  cursor,
  data,
});
const eventFrame = (cursor: number, data: RawEvent): EventFrame => ({
  type: "event",
  cursor,
  data,
});

/** Several frames, in arrival order. */
function applyAll(state: RealtimeState, ...frames: readonly Parameters<typeof applyFrame>[1][]) {
  return frames.reduce(applyFrame, state);
}

// ---------------------------------------------------------------- the tests ---

describe("the initial state", () => {
  it("holds nothing, and an island nobody has laid out", () => {
    expect(EMPTY_STATE.cursor).toBe(0);
    expect(EMPTY_STATE.agents.size).toBe(0);
    expect(EMPTY_STATE.workflows.size).toBe(0);
    expect(EMPTY_STATE.connections.size).toBe(0);
    expect(EMPTY_STATE.executions.size).toBe(0);
    expect(EMPTY_STATE.steps.size).toBe(0);
    expect(EMPTY_STATE.recent).toEqual([]);
    // `null` rather than a default grid: no project has a layout until the
    // auto-layout is called, and inventing one here would draw an island the
    // server does not have.
    expect(EMPTY_STATE.world.layout).toBeNull();
    expect(EMPTY_STATE.world.placements).toEqual([]);
  });
});

describe("applySnapshot", () => {
  it("files every entity the snapshot carries, and the cursor it is true at", () => {
    const world: WorldSnapshot = {
      layout: {
        theme: "island-temperate",
        grid_width: 24,
        grid_height: 24,
        tiles: [],
        landmarks: [],
        camera: {},
      },
      placements: [],
    };
    const frame = snapshotFrame(448_912, {
      agents: [agent("a1"), agent("a2")],
      workflows: [workflow("w1")],
      connections: [connection("c1")],
      executions: [execution("e1")],
      world,
    });

    const state = applySnapshot(EMPTY_STATE, frame);

    expect(state.cursor).toBe(448_912);
    expect([...state.agents.keys()]).toEqual(["a1", "a2"]);
    expect(state.workflows.get("w1")?.slug).toBe("wf-w1");
    expect(state.connections.get("c1")?.kind).toBe("grant_tool");
    expect(state.executions.get("e1")?.status).toBe("running");
    expect(state.world).toEqual(world);
  });

  it("upserts: an agent, workflow or execution it does not mention survives", () => {
    // The case that matters, because a snapshot carries at most the newest 50
    // executions. Treating it as the truth would delete the 51st.
    const first = applySnapshot(
      EMPTY_STATE,
      snapshotFrame(1, {
        agents: [agent("a1")],
        workflows: [workflow("w1")],
        executions: [execution("old")],
      }),
    );

    const second = applySnapshot(
      first,
      snapshotFrame(2, {
        agents: [agent("a2")],
        workflows: [workflow("w2")],
        executions: [execution("new")],
      }),
    );

    expect([...second.agents.keys()].sort()).toEqual(["a1", "a2"]);
    expect([...second.workflows.keys()].sort()).toEqual(["w1", "w2"]);
    expect([...second.executions.keys()].sort()).toEqual(["new", "old"]);
  });

  it("replaces the connections, so one absent from the snapshot is gone", () => {
    // The hole this closes: a `connection.deleted` that fell in a gap the
    // gateway answered with `resync_required` is never delivered, so under an
    // upsert the deleted row would survive every later snapshot with nothing
    // left to remove it. That set arrives complete - `list_all` takes no
    // limit - so absence from it may be read as deletion.
    const before = applyAll(
      EMPTY_STATE,
      connectionFrame(1, connection("c1")),
      connectionFrame(2, connection("c2")),
    );

    const after = applySnapshot(before, snapshotFrame(3, { connections: [connection("c2")] }));

    expect([...after.connections.keys()]).toEqual(["c2"]);
  });

  it("keeps the connections the snapshot does carry, and takes new ones", () => {
    const before = applyFrame(
      EMPTY_STATE,
      connectionFrame(1, connection("c1", { enabled: false })),
    );

    const after = applySnapshot(
      before,
      snapshotFrame(2, { connections: [connection("c1"), connection("c3")] }),
    );

    expect([...after.connections.keys()].sort()).toEqual(["c1", "c3"]);
    // Replaced whole, like every other entity: the snapshot's copy wins.
    expect(after.connections.get("c1")?.enabled).toBe(true);
  });

  it("empties the connections when the snapshot carries none", () => {
    // The limiting case of the rule, and the one an `if (values.length === 0)`
    // shortcut would silently get wrong.
    const before = applyFrame(EMPTY_STATE, connectionFrame(1, connection("c1")));

    const after = applySnapshot(before, snapshotFrame(2));

    expect(after.connections.size).toBe(0);
    // And nothing else was touched by that emptying.
    expect(after.cursor).toBe(2);
  });

  it("replaces an entity it does mention, whole", () => {
    const first = applySnapshot(
      EMPTY_STATE,
      snapshotFrame(1, { agents: [agent("a1", { status: "working", status_reason: "busy" })] }),
    );

    const second = applySnapshot(first, snapshotFrame(2, { agents: [agent("a1")] }));

    expect(second.agents.get("a1")?.status).toBe("idle");
    // Not merged: a field the server cleared is cleared here too.
    expect(second.agents.get("a1")?.status_reason).toBeNull();
  });

  it("clears neither the steps nor the event feed, which it never carries", () => {
    // A re-snapshot after a `resync_required` would otherwise empty the step
    // list of every execution on screen and delete history the client had
    // correctly received.
    const before = applyAll(
      EMPTY_STATE,
      stepFrame(1, step("e1", "draft")),
      eventFrame(2, rawEvent("ev1", 2)),
      connectionFrame(3, connection("c1")),
    );

    // A snapshot that empties the connections at the same time, so the one
    // set that *is* replaced cannot be mistaken for licence to clear the rest.
    const after = applySnapshot(before, snapshotFrame(4, { executions: [execution("e1")] }));

    expect(stepsOf(after, "e1").get("draft")?.status).toBe("running");
    expect(after.recent.map((event) => event.id)).toEqual(["ev1"]);
    expect(after.connections.size).toBe(0);
  });

  it("replaces the world rather than merging it", () => {
    // Unlike the entity sets, the snapshot's `world` is the complete read -
    // the same body `GET …/world` returns - so merging placements would
    // resurrect one that had been removed.
    const placed: WorldSnapshot = {
      layout: null,
      placements: [
        {
          node_kind: "agent",
          node_id: "a1",
          district_id: null,
          tile_q: 0,
          tile_r: 0,
          width: 1,
          height: 1,
          rotation: 0,
          z_order: 0,
          building_kind: "workshop",
          character_kind: null,
          accent_color: null,
          icon: null,
          scale: 1,
          auto_assigned: true,
          hidden: false,
        },
      ],
    };

    const first = applySnapshot(EMPTY_STATE, snapshotFrame(1, { world: placed }));
    const second = applySnapshot(first, snapshotFrame(2, { world: EMPTY_WORLD }));

    expect(first.world.placements).toHaveLength(1);
    expect(second.world.placements).toEqual([]);
  });

  it("gives the two placeholder keys no footprint at all", () => {
    // `integrations` and `approvals` are always empty - neither table exists -
    // so they are read off the wire and stored nowhere. The day one has a
    // table behind it, this is the only module that changes.
    const state = applySnapshot(EMPTY_STATE, snapshotFrame(1));

    expect(Object.keys(state).sort()).toEqual([
      "agents",
      "connections",
      "cursor",
      "executions",
      "recent",
      "steps",
      "workflows",
      "world",
    ]);
  });
});

describe("applyFrame: entity deltas", () => {
  it("upserts an agent, a workflow, a connection and an execution by id", () => {
    const state = applyAll(
      EMPTY_STATE,
      agentFrame(1, agent("a1")),
      workflowFrame(2, workflow("w1")),
      connectionFrame(3, connection("c1")),
      executionFrame(4, execution("e1")),
    );

    expect(state.agents.get("a1")?.id).toBe("a1");
    expect(state.workflows.get("w1")?.id).toBe("w1");
    expect(state.connections.get("c1")?.id).toBe("c1");
    expect(state.executions.get("e1")?.id).toBe("e1");
    expect(state.cursor).toBe(4);
  });

  it("replaces the entity whole rather than merging fields", () => {
    const waiting = agent("a1", { status_reason: "waiting" });
    const before = applyFrame(EMPTY_STATE, agentFrame(1, waiting));
    const after = applyFrame(before, agentFrame(2, agent("a1", { status: "working" })));

    expect(after.agents.get("a1")?.status).toBe("working");
    expect(after.agents.get("a1")?.status_reason).toBeNull();
    expect(after.agents.size).toBe(1);
  });

  it("keeps an archived agent, because an archive is an update", () => {
    const state = applyFrame(
      EMPTY_STATE,
      agentFrame(1, agent("a1", { archived_at: "2026-12-02T10:00:00Z" })),
    );

    // An archived entity stays addressable - the detail route asks for it on
    // purpose - so what to show is the consumer's decision, from this field.
    expect(state.agents.get("a1")?.archived_at).toBe("2026-12-02T10:00:00Z");
  });

  it("removes a connection on its tombstone, and only that one", () => {
    const before = applyAll(
      EMPTY_STATE,
      connectionFrame(1, connection("c1")),
      connectionFrame(2, connection("c2")),
    );

    const after = applyFrame(before, tombstoneFrame(3, "c1"));

    expect([...after.connections.keys()]).toEqual(["c2"]);
    expect(after.cursor).toBe(3);
  });

  it("takes a tombstone for something it never held without complaint", () => {
    const before = applyFrame(EMPTY_STATE, connectionFrame(1, connection("c1")));

    const after = applyFrame(before, tombstoneFrame(2, "never-seen"));

    expect([...after.connections.keys()]).toEqual(["c1"]);
  });
});

describe("applyFrame: steps", () => {
  it("scopes a step by its execution as well as its key", () => {
    // A `step_key` is unique inside one execution and nowhere else, so the
    // same key in two executions is two steps.
    const state = applyAll(
      EMPTY_STATE,
      stepFrame(1, step("e1", "draft", { status: "succeeded" })),
      stepFrame(2, step("e2", "draft", { status: "failed" })),
    );

    expect(stepsOf(state, "e1").get("draft")?.status).toBe("succeeded");
    expect(stepsOf(state, "e2").get("draft")?.status).toBe("failed");
    expect(state.steps.size).toBe(2);
  });

  it("replaces a step on the same pair, including across attempts", () => {
    // A retry adds a row rather than replacing one, and the gateway resolves
    // the step to its highest attempt before building the frame - so the
    // frame that arrives is already the attempt to show.
    const before = applyFrame(EMPTY_STATE, stepFrame(1, step("e1", "draft", { attempt: 0 })));
    const after = applyFrame(
      before,
      stepFrame(2, step("e1", "draft", { attempt: 1, status: "succeeded" })),
    );

    expect(stepsOf(after, "e1").size).toBe(1);
    expect(stepsOf(after, "e1").get("draft")?.attempt).toBe(1);
    expect(stepsOf(after, "e1").get("draft")?.status).toBe("succeeded");
  });

  it("keeps one execution's steps when another's arrive", () => {
    const state = applyAll(
      EMPTY_STATE,
      stepFrame(1, step("e1", "draft")),
      stepFrame(2, step("e1", "review")),
      stepFrame(3, step("e2", "draft")),
    );

    expect([...stepsOf(state, "e1").keys()].sort()).toEqual(["draft", "review"]);
    expect([...stepsOf(state, "e2").keys()]).toEqual(["draft"]);
  });

  it("answers an execution it has no steps for with an empty map", () => {
    expect(stepsOf(EMPTY_STATE, "nothing-here").size).toBe(0);
  });
});

describe("applyFrame: the raw event feed", () => {
  it("keeps events newest first, in arrival order", () => {
    const state = applyAll(
      EMPTY_STATE,
      eventFrame(1, rawEvent("ev1", 1)),
      eventFrame(2, rawEvent("ev2", 2)),
      eventFrame(3, rawEvent("ev3", 3)),
    );

    expect(state.recent.map((event) => event.id)).toEqual(["ev3", "ev2", "ev1"]);
  });

  it("suppresses a repeat by id", () => {
    // Publication is at-least-once, so a repeat is expected rather than
    // exceptional, and the raw feed is the only place it is visible: every
    // other frame is an upsert that a repeat lands on identically.
    const state = applyAll(
      EMPTY_STATE,
      eventFrame(1, rawEvent("ev1", 1)),
      eventFrame(2, rawEvent("ev2", 2)),
      eventFrame(1, rawEvent("ev1", 1)),
    );

    expect(state.recent.map((event) => event.id)).toEqual(["ev2", "ev1"]);
  });

  it("keeps two distinct events a cursor filter would have collapsed", () => {
    // The server cannot actually send this - one row is one `seq` and one
    // `event` frame - so the case is here to pin the rule rather than to
    // describe traffic: suppression is by id, and an implementation that
    // reached for the cursor instead would lose the second of these.
    const state = applyAll(
      EMPTY_STATE,
      eventFrame(7, rawEvent("ev1", 7)),
      eventFrame(7, rawEvent("ev2", 7)),
    );

    expect(state.recent.map((event) => event.id)).toEqual(["ev2", "ev1"]);
  });

  it("admits an event again once it has fallen off the end", () => {
    // The documented bound, asserted rather than left as a claim: suppression
    // is scoped to the ring, so an id older than its capacity is new again.
    let state = applyFrame(EMPTY_STATE, eventFrame(1, rawEvent("ev0", 1)));
    for (let i = 1; i <= RECENT_EVENT_CAPACITY; i += 1) {
      state = applyFrame(state, eventFrame(i + 1, rawEvent(`ev${i}`, i + 1)));
    }
    expect(state.recent.some((event) => event.id === "ev0")).toBe(false);

    const readmitted = applyFrame(state, eventFrame(1, rawEvent("ev0", 1)));

    expect(readmitted.recent[0]?.id).toBe("ev0");
    expect(readmitted.recent).toHaveLength(RECENT_EVENT_CAPACITY);
  });

  it("returns the same state object when it suppresses one", () => {
    const before = applyFrame(EMPTY_STATE, eventFrame(1, rawEvent("ev1", 1)));

    const after = applyFrame(before, eventFrame(1, rawEvent("ev1", 1)));

    // Identity, so a repeat costs a `useSyncExternalStore` consumer no render.
    expect(after).toBe(before);
  });

  it("holds the capacity and evicts the oldest", () => {
    let state = EMPTY_STATE;
    for (let i = 0; i < RECENT_EVENT_CAPACITY + 1; i += 1) {
      state = applyFrame(state, eventFrame(i + 1, rawEvent(`ev${i}`, i + 1)));
    }

    expect(state.recent).toHaveLength(RECENT_EVENT_CAPACITY);
    // Newest first, so the one that fell off the end is the first that arrived.
    expect(state.recent[0]?.id).toBe(`ev${RECENT_EVENT_CAPACITY}`);
    expect(state.recent[RECENT_EVENT_CAPACITY - 1]?.id).toBe("ev1");
    expect(state.recent.some((event) => event.id === "ev0")).toBe(false);
  });
});

describe("applyFrame: the cursor", () => {
  it("applies several frames that share one cursor, and loses none", () => {
    // The single most important rule in this module. An ingested step outcome
    // is `event` **and** `step.updated`, both on one `seq`; a store that
    // skipped a frame whose cursor it had already seen would apply the first
    // and silently drop the second.
    const state = applyAll(
      EMPTY_STATE,
      eventFrame(448_918, rawEvent("ev1", 448_918)),
      stepFrame(448_918, step("e1", "draft", { status: "succeeded" })),
      agentFrame(448_918, agent("a1", { status: "working" })),
    );

    expect(state.recent.map((event) => event.id)).toEqual(["ev1"]);
    expect(stepsOf(state, "e1").get("draft")?.status).toBe("succeeded");
    expect(state.agents.get("a1")?.status).toBe("working");
    expect(state.cursor).toBe(448_918);
  });

  it("lets the later of two frames on one cursor win", () => {
    // The replay case. Under the cursor-minus-one resume rule, a reconnecting
    // socket is re-sent the last row it had already seen, so the same entity
    // arrives twice on one cursor - and arrival order has to settle it,
    // because the second copy is the server's current answer.
    const state = applyAll(
      EMPTY_STATE,
      agentFrame(448_913, agent("a1", { status: "idle" })),
      agentFrame(448_913, agent("a1", { status: "working" })),
    );

    expect(state.agents.get("a1")?.status).toBe("working");
    expect(state.agents.size).toBe(1);
  });

  it("applies a frame whose cursor is lower than one already seen", () => {
    const state = applyAll(
      EMPTY_STATE,
      agentFrame(500, agent("a1")),
      agentFrame(400, agent("a2")),
      eventFrame(300, rawEvent("ev1", 300)),
    );

    expect([...state.agents.keys()].sort()).toEqual(["a1", "a2"]);
    expect(state.recent.map((event) => event.id)).toEqual(["ev1"]);
  });

  it("never moves backwards", () => {
    const state = applyAll(EMPTY_STATE, agentFrame(500, agent("a1")), agentFrame(400, agent("a2")));

    expect(state.cursor).toBe(500);

    // A snapshot cannot drag it back either, which keeps the field readable
    // as "the furthest this connection has got".
    expect(applySnapshot(state, snapshotFrame(1)).cursor).toBe(500);
  });
});

describe("applyFrame: frames that carry no state", () => {
  it("returns the very same state for an unknown frame", () => {
    const before = applyFrame(EMPTY_STATE, agentFrame(1, agent("a1")));

    for (const raw of [
      '{"type":"world.updated","cursor":2,"data":{}}',
      '{"type":"approval.updated","cursor":2,"data":{}}',
      '{"type":"a.later.frame","cursor":2,"data":{}}',
      "not json at all",
      "null",
    ]) {
      const after = applyFrame(before, parseFrame(raw));
      expect(after, raw).toBe(before);
    }
    expect(before.agents.get("a1")?.id).toBe("a1");
  });

  it("returns the very same state for pong, resync_required and error", () => {
    const before = applyFrame(EMPTY_STATE, agentFrame(1, agent("a1")));

    const frames = [
      { type: "pong", server_time: "2026-12-03T09:00:00Z" },
      { type: "resync_required", reason: "consumer_too_slow" },
      { type: "error", code: "invalid_ticket" },
    ] as const;

    for (const frame of frames) {
      // `resync_required` in particular keeps the state: what to do about it
      // is the socket's decision, and throwing away what a client can still
      // show while it re-handshakes would be this module deciding for it.
      expect(applyFrame(before, frame), frame.type).toBe(before);
    }
  });
});

describe("the state a consumer is holding", () => {
  it("is never mutated by a later frame", () => {
    const first = applyAll(
      EMPTY_STATE,
      agentFrame(1, agent("a1")),
      connectionFrame(2, connection("c1")),
      stepFrame(3, step("e1", "draft")),
      eventFrame(4, rawEvent("ev1", 4)),
    );

    const agentsBefore = first.agents;
    const connectionsBefore = first.connections;
    const stepsBefore = first.steps;
    const stepsOfE1Before = stepsOf(first, "e1");
    const recentBefore = first.recent;

    const second = applyAll(
      first,
      agentFrame(5, agent("a2")),
      tombstoneFrame(6, "c1"),
      stepFrame(7, step("e1", "review")),
      eventFrame(8, rawEvent("ev2", 8)),
    );

    // The old state still reads exactly as it did, which is what makes a
    // render in flight and a `useSyncExternalStore` snapshot safe.
    expect(first.agents).toBe(agentsBefore);
    expect([...agentsBefore.keys()]).toEqual(["a1"]);
    expect([...connectionsBefore.keys()]).toEqual(["c1"]);
    expect([...stepsOfE1Before.keys()]).toEqual(["draft"]);
    expect(recentBefore.map((event) => event.id)).toEqual(["ev1"]);
    expect(first.cursor).toBe(4);

    // And the new one is a different object at every level that changed.
    expect(second.agents).not.toBe(agentsBefore);
    expect(second.connections).not.toBe(connectionsBefore);
    expect(second.steps).not.toBe(stepsBefore);
    expect(stepsOf(second, "e1")).not.toBe(stepsOfE1Before);
    expect(second.recent).not.toBe(recentBefore);
  });

  it("cannot be mutated through the types it exposes", () => {
    function wouldNotCompile(state: RealtimeState): void {
      // @ts-expect-error a ReadonlyMap has no `set`: nothing outside this
      // module files an entity, so a consumer cannot put one somewhere the
      // next frame will not find it.
      state.agents.set("a1", agent("a1"));
      // @ts-expect-error a readonly array has no `push`: the feed is replaced
      // on every event, never appended to in place.
      state.recent.push(rawEvent("ev1", 1));
    }

    // Declared and never called. The assertion is a formality; the test is
    // that `tsc` accepts this file at all, which it does only because both
    // lines above really are errors - a `@ts-expect-error` over a line that
    // compiled would itself fail the typecheck. A `Map` has no frozen form,
    // so the guarantee is the type plus the copy-on-write above, and this is
    // what pins the type half of it.
    expect(typeof wouldNotCompile).toBe("function");
  });

  it("leaves the shared empty state alone, however much is applied to it", () => {
    applyAll(
      EMPTY_STATE,
      snapshotFrame(1, { agents: [agent("a1")] }),
      agentFrame(2, agent("a2")),
      eventFrame(3, rawEvent("ev1", 3)),
      stepFrame(4, step("e1", "draft")),
    );

    expect(EMPTY_STATE.cursor).toBe(0);
    expect(EMPTY_STATE.agents.size).toBe(0);
    expect(EMPTY_STATE.steps.size).toBe(0);
    expect(EMPTY_STATE.recent).toEqual([]);
  });
});

describe("the store and the parser together", () => {
  it("applies frames that arrived as text, exactly as the socket will hand them over", () => {
    const wire = [
      JSON.stringify(snapshotFrame(10, { agents: [agent("a1")] })),
      JSON.stringify(agentFrame(11, agent("a1", { status: "working" }))),
      JSON.stringify(stepFrame(12, step("e1", "draft"))),
      JSON.stringify(eventFrame(12, rawEvent("ev1", 12))),
      JSON.stringify(tombstoneFrame(13, "c1")),
      "{ not a frame",
    ];

    const state = wire.map(parseFrame).reduce(applyFrame, EMPTY_STATE);

    expect(state.agents.get("a1")?.status).toBe("working");
    expect(stepsOf(state, "e1").get("draft")?.step_key).toBe("draft");
    expect(state.recent.map((event) => event.id)).toEqual(["ev1"]);
    expect(state.cursor).toBe(13);
  });
});
