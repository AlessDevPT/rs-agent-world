/**
 * What `lib/realtime/frames.ts` accepts, what it refuses, and what it never does.
 *
 * The fixtures below are whole documents, field for field as the server dumps
 * them - `AgentView`, `WorkflowView`, `ConnectionView`, `ExecutionView`,
 * `ExecutionStepView`, `RawEventView` and `WorldView` - so the "nothing is
 * dropped" tests are deep equality against a real payload rather than a spot
 * check on two keys.
 *
 * Three things here are the point rather than coverage. The parser is asserted
 * **total over anything JSON can produce**: a list of hostile inputs has to
 * come back as an answer rather than a throw, because a client that throws on
 * one frame loses the socket and everything after it. `world.updated` and
 * `approval.updated` are asserted **unknown**, which pins that this release
 * invents no frame for a channel the server advertises and does not serve. And
 * the payload types are asserted **assignable** to the REST client's own, by
 * assignment, which is a compile-time check because `tsc` covers this file.
 */

import { describe, expect, it } from "vitest";

import type { Agent } from "@/lib/api/agents";
import type { Execution, ExecutionStep } from "@/lib/api/executions";
import {
  CHANNELS,
  ERROR_INVALID_TICKET,
  isUnknownFrame,
  parseFrame,
  RESYNC_CONSUMER_TOO_SLOW,
  type Connection,
  type ParsedFrame,
  type RawEvent,
  type ServerFrame,
  type Snapshot,
  type UnknownFrame,
  type Workflow,
  type WorldSnapshot,
} from "@/lib/realtime/frames";

// ------------------------------------------------------------- the fixtures ---

const AGENT = {
  id: "11111111-1111-4111-8111-111111111111",
  project_id: "22222222-2222-4222-8222-222222222222",
  agent_key: "scribe",
  display_name: "Scribe",
  interaction_mode: "managed",
  role: "writer",
  description: "writes things down",
  instructions: "be brief",
  kind: "workshop",
  labels: { team: "docs" },
  model_profile_id: "33333333-3333-4333-8333-333333333333",
  model_overrides: { temperature: 0.2 },
  dispatch: {},
  heartbeat_ttl_seconds: 60,
  status: "idle",
  status_reason: null,
  capabilities: ["write"],
  current_task_id: null,
  last_heartbeat_at: "2026-12-03T09:00:00Z",
  archived_at: null,
  liveness: "fresh",
  seconds_since_heartbeat: 12,
};

const WORKFLOW = {
  id: "44444444-4444-4444-8444-444444444444",
  slug: "nightly",
  name: "Nightly digest",
  description: null,
  current_version_id: "55555555-5555-4555-8555-555555555555",
  enabled: true,
  is_test_harness: false,
  test_for_agent_id: null,
  created_at: "2026-12-01T08:00:00Z",
  archived_at: null,
};

const CONNECTION = {
  id: "66666666-6666-4666-8666-666666666666",
  kind: "grant_tool",
  source_kind: "agent",
  source_id: AGENT.id,
  target_kind: "tool",
  target_id: "77777777-7777-4777-8777-777777777777",
  config: { scope: "read" },
  requires_approval: false,
  enabled: true,
};

const TOMBSTONE = {
  project_id: AGENT.project_id,
  entity: "connection",
  id: CONNECTION.id,
};

const EXECUTION = {
  id: "88888888-8888-4888-8888-888888888888",
  workflow_id: WORKFLOW.id,
  workflow_version_id: WORKFLOW.current_version_id,
  status: "running",
  initiator_kind: "user",
  initiator_label: "alex",
  input: { topic: "release" },
  output: null,
  error: null,
  created_at: "2026-12-03T09:00:00Z",
  started_at: "2026-12-03T09:00:01Z",
  finished_at: null,
};

const STEP = {
  step_key: "draft",
  kind: "agent_task",
  status: "running",
  attempt: 0,
  agent_key: "scribe",
  started_at: "2026-12-03T09:00:02Z",
  finished_at: null,
  output: null,
  error: null,
  execution_id: EXECUTION.id,
};

const RAW_EVENT = {
  id: "99999999-9999-4999-8999-999999999999",
  seq: 448_920,
  type: "workflow.step_started",
  occurred_at: "2026-12-03T09:00:02Z",
  subject: { kind: "execution_step", ref: `${EXECUTION.id}:draft` },
  correlation: { execution_ref: EXECUTION.id },
  severity: "info",
  labels: { source: "orchestrator" },
  payload: {},
  payload_withheld: true,
};

const PLACEMENT = {
  node_kind: "agent",
  node_id: AGENT.id,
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
};

const WORLD = {
  layout: {
    theme: "island-temperate",
    grid_width: 24,
    grid_height: 24,
    tiles: [],
    landmarks: [],
    camera: {},
  },
  placements: [PLACEMENT],
};

const SNAPSHOT_DATA = {
  agents: [AGENT],
  workflows: [WORKFLOW],
  connections: [CONNECTION],
  integrations: [],
  executions: [EXECUTION],
  approvals: [],
  world: WORLD,
};

// --------------------------------------------------------------- the helpers ---

/** A frame as it arrives: a string, because that is what `message` carries. */
function wire(frame: unknown): string {
  return JSON.stringify(frame);
}

/** One delta on the wire. */
function delta(type: string, data: unknown, cursor: unknown = 1): string {
  return wire({ type, cursor, data });
}

/** One snapshot on the wire, with `data` overridden key by key. */
function snapshot(over: Record<string, unknown> = {}, cursor = 448_912): string {
  return wire({ type: "snapshot", cursor, data: { ...SNAPSHOT_DATA, ...over } });
}

function frameOfType<T extends ServerFrame["type"]>(
  raw: unknown,
  type: T,
): Extract<ServerFrame, { type: T }> {
  const parsed = parseFrame(raw);
  if (isUnknownFrame(parsed)) {
    throw new Error(`expected ${type}, got unknown (${parsed.reason})`);
  }
  if (parsed.type !== type) throw new Error(`expected ${type}, got ${parsed.type}`);
  // Justified by the two checks above; `Extract` has no runtime form to test.
  return parsed as Extract<ServerFrame, { type: T }>;
}

function refusal(raw: unknown): UnknownFrame {
  const parsed = parseFrame(raw);
  if (!isUnknownFrame(parsed)) throw new Error(`expected a refusal, got ${parsed.type}`);
  return parsed;
}

// ---------------------------------------------------------------- the tests ---

describe("parseFrame: the frames this release serves", () => {
  it("reads a snapshot and keeps every documented key", () => {
    const frame = frameOfType(snapshot(), "snapshot");

    expect(frame.cursor).toBe(448_912);
    expect(frame.data).toEqual(SNAPSHOT_DATA);
    // Present rather than absent, which is why the server sends the two
    // unserved keys at all: a client that must discover which keys exist is a
    // client that breaks when one appears.
    expect(frame.data.integrations).toEqual([]);
    expect(frame.data.approvals).toEqual([]);
  });

  it("accepts the snapshot every real project sends: no layout, no placements", () => {
    const frame = frameOfType(snapshot({ world: { layout: null, placements: [] } }, 0), "snapshot");

    expect(frame.cursor).toBe(0);
    expect(frame.data.world.layout).toBeNull();
    expect(frame.data.world.placements).toEqual([]);
  });

  it("reads an agent delta whole", () => {
    const frame = frameOfType(delta("agent.updated", AGENT, 448_913), "agent.updated");

    expect(frame.cursor).toBe(448_913);
    expect(frame.data).toEqual(AGENT);
  });

  it("reads a workflow delta whole, archived rows included", () => {
    const archived = { ...WORKFLOW, archived_at: "2026-12-02T10:00:00Z" };
    const frame = frameOfType(delta("workflow.updated", archived), "workflow.updated");

    expect(frame.data).toEqual(archived);
    expect(frame.data.archived_at).toBe("2026-12-02T10:00:00Z");
  });

  it("reads a connection delta whole", () => {
    const frame = frameOfType(delta("connection.updated", CONNECTION), "connection.updated");

    expect(frame.data).toEqual(CONNECTION);
  });

  it("reads a connection tombstone, which is the only tombstone there is", () => {
    const frame = frameOfType(delta("connection.deleted", TOMBSTONE), "connection.deleted");

    expect(frame.data).toEqual(TOMBSTONE);
    expect(frame.data.entity).toBe("connection");
  });

  it("reads an execution delta whole", () => {
    const frame = frameOfType(delta("execution.updated", EXECUTION), "execution.updated");

    expect(frame.data).toEqual(EXECUTION);
  });

  it("keeps the execution_id a step delta carries beside the step view", () => {
    const frame = frameOfType(delta("step.updated", STEP), "step.updated");

    expect(frame.data).toEqual(STEP);
    // Addressing rather than state, and the whole reason a client can file
    // the step: a step_key is unique only inside one execution.
    expect(frame.data.execution_id).toBe(EXECUTION.id);
    expect(frame.data.step_key).toBe("draft");
  });

  it("reads a raw event, payload_withheld included", () => {
    const frame = frameOfType(delta("event", RAW_EVENT), "event");

    expect(frame.data).toEqual(RAW_EVENT);
    // The flag exists because `{}` alone would mean both "the producer sent
    // nothing" and "a read model narrows this, read the entity delta".
    expect(frame.data.payload_withheld).toBe(true);
    expect(frame.data.payload).toEqual({});
  });

  it("reads a raw event whose payload was genuinely empty", () => {
    const sent = { ...RAW_EVENT, payload: {}, payload_withheld: false };
    const frame = frameOfType(delta("event", sent), "event");

    expect(frame.data.payload_withheld).toBe(false);
  });

  it("reads the three control frames", () => {
    const pong = frameOfType(wire({ type: "pong", server_time: "2026-12-03T09:00:00Z" }), "pong");
    const resync = wire({ type: "resync_required", reason: RESYNC_CONSUMER_TOO_SLOW });
    const refused = wire({ type: "error", code: ERROR_INVALID_TICKET });

    expect(pong.server_time).toBe("2026-12-03T09:00:00Z");
    expect(frameOfType(resync, "resync_required").reason).toBe("consumer_too_slow");
    expect(frameOfType(refused, "error").code).toBe("invalid_ticket");
  });

  it("carries a resync reason and an error code it has never heard of", () => {
    // Deliberately not unions: the reason set has already grown once, and a
    // union would turn the next addition into a compile error at every
    // consumer while the value stayed a harmless string.
    const resync = wire({ type: "resync_required", reason: "a_later_reason" });
    const failed = wire({ type: "error", code: "a_later_code" });

    expect(frameOfType(resync, "resync_required").reason).toBe("a_later_reason");
    expect(frameOfType(failed, "error").code).toBe("a_later_code");
  });

  it("takes an already-parsed message as readily as a string", () => {
    const frame = frameOfType({ type: "agent.updated", cursor: 9, data: AGENT }, "agent.updated");

    expect(frame.data.agent_key).toBe("scribe");
  });
});

describe("parseFrame: frames that are not this release's", () => {
  it("ignores a world delta, because no served frame carries one", () => {
    // Not because nothing writes a placement - the auto-layout has since
    // 2026-12-02 - but because a `world_*` write appends no `events` row, and
    // every frame is built from one. Inventing `world.updated` here would be
    // inventing protocol.
    const frame = refusal(delta("world.updated", {}));

    expect(frame.reason).toBe("unknown-type");
    expect(frame.claimedType).toBe("world.updated");
  });

  it("ignores an approval delta, whose table does not exist yet", () => {
    expect(refusal(delta("approval.updated", {})).reason).toBe("unknown-type");
  });

  it("ignores the frames the superseded specification documents", () => {
    for (const type of ["task.updated", "run.updated", "subscribe", "ping"]) {
      const frame = refusal(delta(type, {}));
      expect(frame.reason, type).toBe("unknown-type");
      expect(frame.claimedType, type).toBe(type);
    }
  });
});

describe("parseFrame: malformed input", () => {
  it("refuses a string that is not JSON", () => {
    expect(refusal("not json at all").reason).toBe("not-json");
    expect(refusal("{").reason).toBe("not-json");
    expect(refusal("").reason).toBe("not-json");
  });

  it("refuses well-formed JSON that is not an object", () => {
    for (const raw of ["null", "[]", "[1,2]", "42", '"a string"', "true"]) {
      expect(refusal(raw).reason, raw).toBe("not-an-object");
    }
  });

  it("refuses an envelope with no usable type", () => {
    const broken = [{}, { type: 1 }, { type: "" }, { type: null }, { type: ["agent.updated"] }];

    for (const raw of broken) {
      expect(refusal(wire(raw)).reason).toBe("no-type");
    }
  });

  it("refuses a delta whose cursor is missing or not a whole number", () => {
    const missing = refusal(wire({ type: "agent.updated", data: AGENT }));
    expect(missing.reason).toBe("bad-envelope");
    expect(missing.claimedType).toBe("agent.updated");

    for (const cursor of [null, "448913", 1.5, -1]) {
      const frame = refusal(delta("agent.updated", AGENT, cursor));
      expect(frame.reason, String(cursor)).toBe("bad-envelope");
      expect(frame.claimedType, String(cursor)).toBe("agent.updated");
    }

    // Not through `wire`: `JSON.stringify` turns both into `null`, so the
    // only way to present them as numbers is the already-parsed path.
    for (const cursor of [Number.NaN, Number.POSITIVE_INFINITY]) {
      const frame = refusal({ type: "agent.updated", cursor, data: AGENT });
      expect(frame.reason, String(cursor)).toBe("bad-envelope");
    }
  });

  it("refuses a delta whose data is not an object", () => {
    for (const data of [undefined, null, [], "{}", 7]) {
      expect(refusal(delta("agent.updated", data)).reason).toBe("bad-envelope");
    }
  });

  it("refuses an entity delta with no id to file it under", () => {
    const types = ["agent.updated", "workflow.updated", "connection.updated", "execution.updated"];

    for (const type of types) {
      const frame = refusal(delta(type, { display_name: "no id here" }));
      expect(frame.reason, type).toBe("bad-payload");
      expect(frame.claimedType, type).toBe(type);
    }
    expect(refusal(delta("agent.updated", { ...AGENT, id: 17 })).reason).toBe("bad-payload");
  });

  it("refuses a tombstone with no id, or for an entity it cannot file", () => {
    const { id: _unused, ...idless } = TOMBSTONE;

    expect(refusal(delta("connection.deleted", idless)).reason).toBe("bad-payload");
    expect(refusal(delta("connection.deleted", { ...TOMBSTONE, entity: "agent" })).reason).toBe(
      "bad-payload",
    );
    expect(refusal(delta("connection.deleted", { ...TOMBSTONE, entity: 1 })).reason).toBe(
      "bad-payload",
    );
  });

  it("refuses a step delta missing either half of its key", () => {
    const { execution_id: _noExecutionId, ...noExecution } = STEP;
    const { step_key: _noStepKey, ...noKey } = STEP;

    expect(refusal(delta("step.updated", noExecution)).reason).toBe("bad-payload");
    expect(refusal(delta("step.updated", noKey)).reason).toBe("bad-payload");
  });

  it("refuses a raw event with no id or no seq", () => {
    const { id: _noId, ...idless } = RAW_EVENT;

    expect(refusal(delta("event", idless)).reason).toBe("bad-payload");
    expect(refusal(delta("event", { ...RAW_EVENT, seq: "448920" })).reason).toBe("bad-payload");
    expect(refusal(delta("event", { ...RAW_EVENT, seq: 1.5 })).reason).toBe("bad-payload");
  });

  it("refuses a snapshot whose keys are the wrong containers", () => {
    const broken: readonly Record<string, unknown>[] = [
      { agents: {} },
      { workflows: null },
      { connections: "none" },
      { integrations: 0 },
      { executions: undefined },
      { approvals: {} },
      { world: [] },
      { world: { layout: "temperate", placements: [] } },
      { world: { layout: null, placements: {} } },
      { world: { layout: null } },
    ];

    for (const over of broken) {
      const frame = refusal(snapshot(over));
      expect(frame.reason, JSON.stringify(over)).toBe("bad-payload");
      expect(frame.claimedType).toBe("snapshot");
    }
  });

  it("refuses a snapshot holding one row it could not file", () => {
    // The snapshot is a store's whole initial state, so one unusable row is
    // worth refusing the frame for: a consumer told the array is `Agent[]`
    // would otherwise read `undefined.id` on it.
    const broken: readonly Record<string, unknown>[] = [
      { agents: [null] },
      { agents: [AGENT, { display_name: "no id" }] },
      { agents: [{ ...AGENT, id: 17 }] },
      { workflows: ["nightly"] },
      { connections: [[]] },
      { executions: [{ ...EXECUTION, id: null }] },
      { world: { ...WORLD, placements: [7] } },
      { world: { ...WORLD, placements: [{ ...PLACEMENT, node_id: null }] } },
      { world: { ...WORLD, placements: [{ ...PLACEMENT, node_kind: undefined }] } },
    ];

    for (const over of broken) {
      expect(refusal(snapshot(over)).reason, JSON.stringify(over)).toBe("bad-payload");
    }
  });

  it("refuses a control frame whose one field is missing or mistyped", () => {
    expect(refusal(wire({ type: "pong" })).reason).toBe("bad-envelope");
    expect(refusal(wire({ type: "pong", server_time: 1_764_759_600 })).reason).toBe("bad-envelope");
    expect(refusal(wire({ type: "resync_required" })).reason).toBe("bad-envelope");
    expect(refusal(wire({ type: "resync_required", reason: null })).reason).toBe("bad-envelope");
    expect(refusal(wire({ type: "error" })).reason).toBe("bad-envelope");
    expect(refusal(wire({ type: "error", code: 401 })).reason).toBe("bad-envelope");
  });
});

describe("parseFrame: totality", () => {
  it("never throws on anything JSON can produce", () => {
    const deep: Record<string, unknown> = {};
    let node = deep;
    for (let i = 0; i < 200; i += 1) {
      const next: Record<string, unknown> = {};
      node["next"] = next;
      node = next;
    }
    const circular: Record<string, unknown> = { type: "agent.updated", cursor: 1 };
    circular["data"] = circular;

    const hostile: readonly unknown[] = [
      undefined,
      null,
      0,
      Number.NaN,
      "",
      "}{",
      "[[[[",
      '{"type":"snapshot"}',
      '{"type":"event","cursor":1}',
      '{"__proto__":{"polluted":true},"type":"agent.updated","cursor":1,"data":{"id":"x"}}',
      "x".repeat(100_000),
      [],
      [{ type: "agent.updated" }],
      () => undefined,
      Symbol("frame"),
      123n,
      new Date(),
      new Map(),
      deep,
      circular,
      { type: "agent.updated", cursor: 1, data: { id: "x", nested: deep } },
    ];

    for (const raw of hostile) {
      expect(() => parseFrame(raw), String(typeof raw)).not.toThrow();
      // And the answer is always one of the two shapes, never undefined.
      const parsed: ParsedFrame = parseFrame(raw);
      expect(isUnknownFrame(parsed) || typeof parsed.type === "string").toBe(true);
    }
  });

  it("reports no claimed type when there was none to report", () => {
    expect(refusal("not json").claimedType).toBeNull();
    expect(refusal("null").claimedType).toBeNull();
    expect(refusal(wire({ cursor: 1 })).claimedType).toBeNull();
  });

  it("does not let a prototype-polluting key become a frame", () => {
    const frame = parseFrame('{"__proto__":{"type":"snapshot"}}');

    expect(isUnknownFrame(frame)).toBe(true);
    expect(({} as Record<string, unknown>)["type"]).toBeUndefined();
  });
});

describe("the wire types", () => {
  it("are assignable to the REST client's own where the API shares a view", () => {
    const agentFrame = frameOfType(delta("agent.updated", AGENT), "agent.updated");
    const executionFrame = frameOfType(delta("execution.updated", EXECUTION), "execution.updated");
    const stepFrame = frameOfType(delta("step.updated", STEP), "step.updated");
    const snapshotFrame = frameOfType(snapshot(), "snapshot");

    // The assignments are the test, and `tsc --noEmit` covers this file.
    // `frames.py` dumps `AgentView`, `ExecutionView` and `ExecutionStepView` -
    // the same models the REST routes return - and `frames.ts` imports those
    // three types rather than restating them, which is where the reuse
    // actually lives. What these lines prove is the consequence: a delta's
    // payload goes where the REST client's type is expected, so a page and a
    // socket can hold one shape.
    const agent: Agent = agentFrame.data;
    const execution: Execution = executionFrame.data;
    const step: ExecutionStep = stepFrame.data;
    const agents: readonly Agent[] = snapshotFrame.data.agents;
    const executions: readonly Execution[] = snapshotFrame.data.executions;

    expect([agent.id, execution.id, step.step_key]).toEqual([AGENT.id, EXECUTION.id, "draft"]);
    expect([agents.length, executions.length]).toEqual([1, 1]);
  });

  it("define the four shapes the REST client has no type for", () => {
    const data: Snapshot = frameOfType(snapshot(), "snapshot").data;
    const raw: RawEvent = frameOfType(delta("event", RAW_EVENT), "event").data;

    const workflows: readonly Workflow[] = data.workflows;
    const connections: readonly Connection[] = data.connections;
    const world: WorldSnapshot = data.world;

    expect(workflows.map((w) => w.slug)).toEqual(["nightly"]);
    expect(connections.map((c) => c.kind)).toEqual(["grant_tool"]);
    expect(world.placements.map((p) => p.node_kind)).toEqual(["agent"]);
    expect([raw.severity, raw.subject.kind]).toEqual(["info", "execution_step"]);
  });

  it("list the eight channels the gateway accepts", () => {
    expect(CHANNELS).toEqual([
      "agents",
      "workflows",
      "connections",
      "integrations",
      "executions",
      "approvals",
      "events",
      "world",
    ]);
  });
});
