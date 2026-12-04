/**
 * `reduceUi` and `dispatch`: ui effects stay inside the island, and a call
 * leaves only through an action the caller injected.
 *
 * The move route does not exist, so the production shape of deps omits
 * `movePlacement` and the effect is `not_available`. The tests that pass an
 * action are what prove the injection and the re-check: a Live Mode intent,
 * and an intent with `arrange` false, must not reach that action even though
 * it was supplied.
 */

import { describe, expect, it, vi } from "vitest";

import { dispatch, invokeAutolayout } from "@/world/dispatch/dispatch";
import type { DispatchDeps, MovePlacementCall, WorldActionResult } from "@/world/dispatch/dispatch";
import { EMPTY_UI, reduceUi } from "@/world/dispatch/ui";
import type { Intent, ObjectRef, WorldSnapshot } from "@/world/types";

const NODE: ObjectRef = { kind: "node", nodeKind: "agent", id: "a1" };
const OTHER: ObjectRef = { kind: "node", nodeKind: "workflow", id: "w1" };

const SNAPSHOT: WorldSnapshot = { layout: null, placements: [] };

const SELECT: Intent = { kind: "Select", target: NODE };
const OPEN: Intent = { kind: "OpenInspector", target: NODE };
const CLEAR: Intent = { kind: "ClearSelection" };
const MOVE: Intent = { kind: "MovePlacement", ref: NODE, tile: { q: 1, r: 0 } };
const MOVE_TURN: Intent = { kind: "MovePlacement", ref: NODE, tile: { q: 1, r: 0 }, rotation: 90 };

function deps(over: {
  readonly mode?: DispatchDeps["mode"];
  readonly arrange?: boolean;
  readonly move?: DispatchDeps["movePlacement"];
  readonly autolayout?: DispatchDeps["autolayout"];
} = {}): DispatchDeps {
  const base: DispatchDeps = {
    projectId: "p1",
    mode: over.mode ?? "build",
    can: { inspect: true, arrange: over.arrange ?? true, configure: false },
    autolayout: over.autolayout ?? (async () => ({ ok: true, data: SNAPSHOT })),
  };
  if (over.move === undefined) return base;
  return { ...base, movePlacement: over.move };
}

describe("reduceUi", () => {
  it("sets the selection and leaves the inspector alone", () => {
    const before = { selection: null, inspector: OTHER };

    expect(reduceUi(before, SELECT)).toEqual({ selection: NODE, inspector: OTHER });
    expect(before).toEqual({ selection: null, inspector: OTHER });
  });

  it("opens the inspector and leaves the selection alone", () => {
    const before = { selection: OTHER, inspector: null };

    expect(reduceUi(before, OPEN)).toEqual({ selection: OTHER, inspector: NODE });
  });

  it("clears the selection and closes the inspector together", () => {
    expect(reduceUi({ selection: NODE, inspector: OTHER }, CLEAR)).toEqual(EMPTY_UI);
  });

  it("composes the pair a pick emits, and ignores a move", () => {
    const selected = reduceUi(EMPTY_UI, SELECT);
    const opened = selected === null ? null : reduceUi(selected, OPEN);

    expect(opened).toEqual({ selection: NODE, inspector: NODE });
    expect(reduceUi({ selection: NODE, inspector: NODE }, MOVE)).toBeNull();
  });
});

describe("dispatch", () => {
  it("returns a ui effect and calls nothing", async () => {
    const autolayout = vi.fn(async () => ({ ok: true as const, data: SNAPSHOT }));
    const move = vi.fn(async () => ({ ok: true as const, data: SNAPSHOT }));
    const given = deps({ autolayout, move });
    const before = { selection: null, inspector: OTHER };

    const selected = await dispatch(SELECT, given, before);
    const opened = await dispatch(OPEN, given, before);
    const cleared = await dispatch(CLEAR, given, { selection: NODE, inspector: NODE });

    expect(selected).toEqual({ kind: "ui", ui: { selection: NODE, inspector: OTHER } });
    expect(opened).toEqual({ kind: "ui", ui: { selection: null, inspector: NODE } });
    expect(cleared).toEqual({ kind: "ui", ui: EMPTY_UI });
    expect(autolayout).not.toHaveBeenCalled();
    expect(move).not.toHaveBeenCalled();
  });

  it("returns the injected move, including its failure and request id", async () => {
    const seen: MovePlacementCall[] = [];
    const move = vi.fn(async (call: MovePlacementCall) => {
      seen.push(call);
      const failed: WorldActionResult<WorldSnapshot> = {
        ok: false,
        message: "taken",
        requestId: "req-1",
      };
      return failed;
    });

    const effect = await dispatch(MOVE_TURN, deps({ move }), EMPTY_UI);

    expect(effect).toEqual({
      kind: "call",
      result: { ok: false, message: "taken", requestId: "req-1" },
    });
    expect(seen).toEqual([
      { projectId: "p1", ref: NODE, tile: { q: 1, r: 0 }, rotation: 90 },
    ]);
  });

  it("omits rotation when the intent does not carry one", async () => {
    const move = vi.fn(async (call: MovePlacementCall) => {
      expect(call).not.toHaveProperty("rotation");
      return { ok: true as const, data: SNAPSHOT };
    });

    const effect = await dispatch(MOVE, deps({ move }), EMPTY_UI);

    expect(effect).toEqual({ kind: "call", result: { ok: true, data: SNAPSHOT } });
    expect(move).toHaveBeenCalledOnce();
  });

  it("answers not_available when no move action was injected", async () => {
    const autolayout = vi.fn(async () => ({ ok: true as const, data: SNAPSHOT }));

    const effect = await dispatch(MOVE, deps({ autolayout }), EMPTY_UI);

    expect(effect).toEqual({ kind: "call", result: { ok: false, message: "not_available" } });
    expect(autolayout).not.toHaveBeenCalled();
  });

  it("does not call an injected move when Live Mode or can.arrange forbids it", async () => {
    const move = vi.fn(async () => ({ ok: true as const, data: SNAPSHOT }));

    const live = await dispatch(MOVE, deps({ mode: "live", arrange: true, move }), EMPTY_UI);
    const viewer = await dispatch(MOVE, deps({ mode: "build", arrange: false, move }), EMPTY_UI);

    expect(live).toEqual({ kind: "call", result: { ok: false, message: "forbidden" } });
    expect(viewer).toEqual({ kind: "call", result: { ok: false, message: "forbidden" } });
    expect(move).not.toHaveBeenCalled();
  });
});

describe("invokeAutolayout", () => {
  it("calls the injected action with the project id and returns its result", async () => {
    const autolayout = vi.fn(async (projectId: string) => {
      expect(projectId).toBe("p1");
      return { ok: true as const, data: SNAPSHOT };
    });

    const effect = await invokeAutolayout(deps({ mode: "live", arrange: true, autolayout }));

    expect(effect).toEqual({ kind: "call", result: { ok: true, data: SNAPSHOT } });
    expect(autolayout).toHaveBeenCalledOnce();
  });

  it("does not call it when the viewer may not arrange", async () => {
    const autolayout = vi.fn(async () => ({ ok: true as const, data: SNAPSHOT }));

    const effect = await invokeAutolayout(deps({ arrange: false, autolayout }));

    expect(effect).toEqual({ kind: "call", result: { ok: false, message: "forbidden" } });
    expect(autolayout).not.toHaveBeenCalled();
  });

  it("passes a failure through, request id included", async () => {
    const autolayout = vi.fn(async () => ({
      ok: false as const,
      message: "unavailable",
      requestId: "req-2",
    }));

    const effect = await invokeAutolayout(deps({ autolayout }));

    expect(effect).toEqual({
      kind: "call",
      result: { ok: false, message: "unavailable", requestId: "req-2" },
    });
  });
});
