/**
 * The island's two calls: what each sends, and that a refusal stays a refusal.
 *
 * `fetch` is stubbed and the real `apiFetch` runs underneath, so these assert
 * the request this module actually makes — path, method, bearer, and the
 * absence of a body — rather than a mock of itself.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api/client";
import { autolayoutWorld, getWorld, type WorldView } from "@/lib/api/world";

interface Call {
  readonly url: string;
  readonly init: { method?: string; body?: unknown; headers?: Record<string, string> };
}

function stubFetch(status: number, body: unknown): { calls: Call[] } {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: Call["init"]) => {
      calls.push({ url, init });
      return { ok: status < 400, status, statusText: "", json: async () => body };
    }),
  );
  return { calls };
}

function path(url: string): string {
  return url.replace(/^https?:\/\/[^/]+/, "");
}

const EMPTY: WorldView = { layout: null, placements: [] };

const LAID: WorldView = {
  layout: {
    theme: "island-temperate",
    grid_width: 24,
    grid_height: 16,
    tiles: [],
    landmarks: [],
    camera: {},
  },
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

function problem(status: number, detail: string): object {
  return {
    type: "https://docs.agentworld.dev/errors/refused",
    title: "Refused",
    status,
    detail,
    instance: "req_world",
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("getWorld", () => {
  it("gets the project's world with the bearer and no body", async () => {
    const { calls } = stubFetch(200, EMPTY);

    const world = await getWorld("token-1", "p-1");

    expect(calls).toHaveLength(1);
    expect(path(calls[0]?.url ?? "")).toBe("/v1/projects/p-1/world");
    expect(calls[0]?.init.method).toBeUndefined();
    expect(calls[0]?.init.headers?.["authorization"]).toBe("Bearer token-1");
    expect(calls[0]?.init.body).toBeUndefined();
    expect(calls[0]?.init.headers?.["content-type"]).toBeUndefined();
    expect(world).toEqual(EMPTY);
  });

  it("returns the body unchanged, layout and placements included", async () => {
    stubFetch(200, LAID);

    const world = await getWorld("token-1", "p-1");

    expect(world).toEqual(LAID);
  });

  it("turns a 404 for a project the caller cannot see into a typed error", async () => {
    stubFetch(404, problem(404, "Project not found"));

    const error = await getWorld("token-1", "nope").catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ApiError);
    const api = error as ApiError;
    expect(api.problem.status).toBe(404);
    expect(api.requestId).toBe("req_world");
    expect(api.isRetryable).toBe(false);
  });
});

describe("autolayoutWorld", () => {
  it("posts to the autolayout route with the bearer and no body", async () => {
    const { calls } = stubFetch(200, LAID);

    const world = await autolayoutWorld("token-1", "p-1");

    expect(calls).toHaveLength(1);
    expect(path(calls[0]?.url ?? "")).toBe("/v1/projects/p-1/world/autolayout");
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.headers?.["authorization"]).toBe("Bearer token-1");
    // The route takes no body. Sending `{}` would invent a request shape.
    expect(calls[0]?.init.body).toBeUndefined();
    expect(calls[0]?.init.headers?.["content-type"]).toBeUndefined();
    expect(world).toEqual(LAID);
  });

  it("passes a 403 through, because a viewer is refused here and not remapped", async () => {
    stubFetch(403, problem(403, "You need the member role"));

    const error = (await autolayoutWorld("token-1", "p-1").catch(
      (caught: unknown) => caught,
    )) as ApiError;

    expect(error).toBeInstanceOf(ApiError);
    expect(error.problem.status).toBe(403);
    expect(error.problem.detail).toBe("You need the member role");
    expect(error.isRetryable).toBe(false);
  });

  it("marks a 503 retryable on the error object", async () => {
    stubFetch(503, problem(503, "Try again"));

    const error = (await autolayoutWorld("token-1", "p-1").catch(
      (caught: unknown) => caught,
    )) as ApiError;

    expect(error.isRetryable).toBe(true);
  });
});
