/**
 * When the panel asks for a layout, and which world it shows afterwards.
 *
 * The component is a shell over these functions. A new `state` reference is
 * how it notices a change, so a projection that allocated one on every call
 * would re-render forever — the identity assertions below are that gate.
 */

import { describe, expect, it } from "vitest";

import {
  applyAutolayout,
  autolayoutThrown,
  foldAutolayoutResult,
  initialIslandLive,
  projectIsland,
  type IslandLive,
  type IslandObservation,
} from "@/lib/island/live-world";

interface Ground {
  readonly tag: string;
  readonly placements: readonly { readonly node_kind: string }[];
}

function ground(tag: string, kinds: readonly string[] = []): Ground {
  return { tag, placements: kinds.map((node_kind) => ({ node_kind })) };
}

function observe(
  world: Ground,
  cursor: number | null,
  canArrange: boolean,
): IslandObservation<Ground> {
  return { world, cursor, canArrange };
}

describe("projectIsland", () => {
  it("does not ask before a snapshot, even though the initial world is empty", () => {
    const empty = ground("initial");

    const view = projectIsland(initialIslandLive<Ground>(), observe(empty, null, true));

    expect(view.start).toBe(false);
    expect(view.shown).toBe(empty);
    expect(view.state.asked).toBe(false);
  });

  it("asks once when a member's snapshot has no placements, including cursor 0", () => {
    const empty = ground("snap");
    const obs = observe(empty, 0, true);

    const first = projectIsland(initialIslandLive<Ground>(), obs);
    const second = projectIsland(first.state, obs);

    expect(first.start).toBe(true);
    expect(first.state.pending).toBe(true);
    expect(first.state.base).toBe(empty);
    expect(first.shown).toBe(empty);
    expect(second.start).toBe(false);
    expect(second.state).toBe(first.state);
  });

  it("does not ask for a viewer", () => {
    const view = projectIsland(initialIslandLive<Ground>(), observe(ground("snap"), 4, false));

    expect(view.start).toBe(false);
    expect(view.state.asked).toBe(false);
  });

  it("does not ask when the snapshot already has a placement, hidden or not", () => {
    const placed = ground("snap", ["agent"]);

    const view = projectIsland(initialIslandLive<Ground>(), observe(placed, 1, true));

    expect(view.start).toBe(false);
    expect(placed.placements).toHaveLength(1);
  });

  it("holds the returned world over the stream, and a delta does not clear it", () => {
    const empty = ground("snap");
    const laid = ground("laid", ["agent", "agent", "workflow"]);
    const asked = projectIsland(initialIslandLive<Ground>(), observe(empty, 0, true)).state;
    const held = foldAutolayoutResult(asked, observe(empty, 0, true), { ok: true, world: laid });

    const during = projectIsland(held, observe(empty, 7, true));

    expect(during.shown).toBe(laid);
    expect(during.start).toBe(false);
    expect(during.state).toBe(held);
    expect(during.shown.placements).toHaveLength(3);
  });

  it("clears the override when the next snapshot replaces the world", () => {
    const empty = ground("snap");
    const laid = ground("laid", ["agent"]);
    const next = ground("next", ["agent"]);
    const held = foldAutolayoutResult(
      projectIsland(initialIslandLive<Ground>(), observe(empty, 0, true)).state,
      observe(empty, 0, true),
      { ok: true, world: laid },
    );

    const view = projectIsland(held, observe(next, 2, true));
    const again = projectIsland(view.state, observe(next, 2, true));

    expect(view.shown).toBe(next);
    expect(view.state.override).toBeNull();
    expect(view.start).toBe(false);
    expect(again.state).toBe(view.state);
  });

  it("clears the override on resync without replacing the world, and does not ask again", () => {
    const empty = ground("snap");
    const laid = ground("laid", ["agent"]);
    const held = foldAutolayoutResult(
      projectIsland(initialIslandLive<Ground>(), observe(empty, 3, true)).state,
      observe(empty, 3, true),
      { ok: true, world: laid },
    );

    const resync = projectIsland(held, observe(empty, null, true));
    const after = projectIsland(resync.state, observe(ground("fresh"), 1, true));

    expect(resync.shown).toBe(empty);
    expect(resync.start).toBe(false);
    expect(after.start).toBe(false);
    expect(after.shown.tag).toBe("fresh");
  });

  it("does not ask again after a refusal, while the world is still empty", () => {
    const empty = ground("snap");
    const obs = observe(empty, 0, true);
    const refused = foldAutolayoutResult(
      projectIsland(initialIslandLive<Ground>(), obs).state,
      obs,
      { ok: false, message: "You need the member role" },
    );

    const view = projectIsland(refused, obs);

    expect(view.start).toBe(false);
    expect(view.state).toBe(refused);
    expect(view.state.failure).toBe("You need the member role");
    expect(view.shown).toBe(empty);
  });

  it("drops an answer that lands after a snapshot, and does not ask again", () => {
    const first = ground("snap");
    const second = ground("later");
    const laid = ground("laid", ["agent"]);
    const pending = projectIsland(initialIslandLive<Ground>(), observe(first, 0, true)).state;
    const during = projectIsland(pending, observe(second, 1, true));

    const dropped = foldAutolayoutResult(during.state, observe(second, 1, true), {
      ok: true,
      world: laid,
    });
    const after = projectIsland(dropped, observe(second, 1, true));

    expect(during.start).toBe(false);
    expect(dropped.override).toBeNull();
    expect(dropped.pending).toBe(false);
    expect(after.shown).toBe(second);
    expect(after.start).toBe(false);
  });

  it("drops an answer that lands during a resync", () => {
    const empty = ground("snap");
    const laid = ground("laid", ["agent"]);
    const pending = projectIsland(initialIslandLive<Ground>(), observe(empty, 0, true)).state;

    const dropped = foldAutolayoutResult(pending, observe(empty, null, true), {
      ok: true,
      world: laid,
    });

    expect(projectIsland(dropped, observe(empty, null, true)).shown).toBe(empty);
    expect(dropped.pending).toBe(false);
  });

  it("ignores a second answer", () => {
    const empty = ground("snap");
    const laid = ground("laid", ["agent"]);
    const other = ground("other", ["workflow"]);
    const obs = observe(empty, 0, true);
    const once = foldAutolayoutResult(
      projectIsland(initialIslandLive<Ground>(), obs).state,
      obs,
      { ok: true, world: laid },
    );

    const twice = foldAutolayoutResult(once, obs, { ok: true, world: other });

    expect(twice).toBe(once);
    expect(projectIsland(twice, obs).shown).toBe(laid);
  });
});

describe("applyAutolayout", () => {
  it("applies the answer to the pending state when React still holds the initial one", () => {
    const empty = ground("snap");
    const laid = ground("laid", ["agent"]);
    const obs = observe(empty, 0, true);
    const pending = projectIsland(initialIslandLive<Ground>(), obs).state;

    const applied = applyAutolayout(initialIslandLive<Ground>(), pending, obs, { ok: true, world: laid });

    expect(projectIsland(applied, obs).shown).toBe(laid);
  });

  it("keeps a result already committed when a late answer arrives", () => {
    const empty = ground("snap");
    const laid = ground("laid", ["agent"]);
    const obs = observe(empty, 0, true);
    const pending = projectIsland(initialIslandLive<Ground>(), obs).state;
    const committed = foldAutolayoutResult(pending, obs, { ok: true, world: laid });

    const again = applyAutolayout(committed, pending, obs, {
      ok: true,
      world: ground("late", ["workflow"]),
    });

    expect(again).toBe(committed);
  });
});

describe("autolayoutThrown", () => {
  it("uses the error's message", () => {
    expect(autolayoutThrown(new Error("socket hang up"))).toEqual({
      ok: false,
      message: "socket hang up",
    });
  });

  it("names the failure when the throw carries no sentence", () => {
    expect(autolayoutThrown("nope")).toEqual({
      ok: false,
      message: "The island could not be laid out",
    });
    expect(autolayoutThrown(new Error(""))).toEqual({
      ok: false,
      message: "The island could not be laid out",
    });
  });
});

describe("the ask is once across a whole visit", () => {
  it("asks on the empty snapshot, shows the answer, then follows the next snapshot", () => {
    const empty = ground("snap");
    const laid = ground("laid", ["agent"]);
    const next = ground("next", ["agent", "workflow"]);
    let state: IslandLive<Ground> = initialIslandLive<Ground>();
    const starts: boolean[] = [];

    const step = (world: Ground, cursor: number | null): Ground => {
      const view = projectIsland(state, observe(world, cursor, true));
      starts.push(view.start);
      state = view.state;
      return view.shown;
    };

    expect(step(empty, null)).toBe(empty);
    expect(step(empty, 0)).toBe(empty);
    state = foldAutolayoutResult(state, observe(empty, 0, true), { ok: true, world: laid });
    expect(step(empty, 0)).toBe(laid);
    expect(step(empty, 5)).toBe(laid);
    expect(step(next, 6)).toBe(next);
    expect(starts).toEqual([false, true, false, false, false]);
  });
});
