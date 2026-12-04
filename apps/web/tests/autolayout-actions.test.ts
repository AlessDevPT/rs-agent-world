/**
 * The server action behind laying an island out.
 *
 * Mocked down to the session, with the real API client underneath and `fetch`
 * stubbed. What these assert is the action's own behaviour: that it asks for
 * the session every time and uses the token that ask just returned, that it
 * hands the world back, that a 403 from a viewer arrives as a failure rather
 * than being swallowed, and that it revalidates nothing.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/session", () => ({
  requireSession: vi.fn(async () => ({ token: "token-1", me: { workspaces: [] } })),
}));

import { revalidatePath } from "next/cache";

import { autolayoutAction } from "@/app/actions";
import { requireSession } from "@/lib/session";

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

const WORLD = {
  layout: {
    theme: "island-temperate",
    grid_width: 24,
    grid_height: 16,
    tiles: [],
    landmarks: [],
    camera: {},
  },
  placements: [],
};

function problem(status: number, detail: string): object {
  return {
    type: "https://docs.agentworld.dev/errors/refused",
    title: "Refused",
    status,
    detail,
    instance: "req_layout",
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("autolayoutAction", () => {
  it("hands back the world the API laid out", async () => {
    const { calls } = stubFetch(200, WORLD);

    const result = await autolayoutAction("p-1");

    expect(result).toEqual({ ok: true, world: WORLD });
    expect(path(calls[0]?.url ?? "")).toBe("/v1/projects/p-1/world/autolayout");
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.body).toBeUndefined();
    expect(calls[0]?.init.headers?.["authorization"]).toBe("Bearer token-1");
  });

  it("reads the session on every call and sends the token that read returned", async () => {
    const { calls } = stubFetch(200, WORLD);
    vi.mocked(requireSession)
      .mockResolvedValueOnce({ token: "token-a", me: { workspaces: [] } } as never)
      .mockResolvedValueOnce({ token: "token-b", me: { workspaces: [] } } as never);

    await autolayoutAction("p-1");
    await autolayoutAction("p-1");

    expect(vi.mocked(requireSession)).toHaveBeenCalledTimes(2);
    expect(calls[0]?.init.headers?.["authorization"]).toBe("Bearer token-a");
    expect(calls[1]?.init.headers?.["authorization"]).toBe("Bearer token-b");
  });

  it("revalidates nothing, because the page does not render the world", async () => {
    stubFetch(200, WORLD);

    await autolayoutAction("p-1");

    expect(vi.mocked(revalidatePath)).not.toHaveBeenCalled();
  });

  it("reports a 403 for a viewer, with the status that distinguishes it", async () => {
    stubFetch(403, problem(403, "You need the member role"));

    const result = await autolayoutAction("p-1");

    expect(result).toEqual({
      ok: false,
      message: "You need the member role",
      requestId: "req_layout",
      field: undefined,
      status: 403,
      codes: undefined,
    });
  });

  it("reports a 404 for a project the caller cannot see", async () => {
    stubFetch(404, problem(404, "Project not found"));

    const result = await autolayoutAction("nope");

    expect(result).toMatchObject({ ok: false, status: 404, message: "Project not found" });
  });

  it("reports a failure the layout call itself threw, with no status", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("fetch failed");
      }),
    );

    const result = await autolayoutAction("p-1");

    expect(result).toEqual({ ok: false, message: "fetch failed" });
  });
});
