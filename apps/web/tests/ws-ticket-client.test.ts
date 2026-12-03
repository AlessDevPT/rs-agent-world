/**
 * The ticket call: what it sends, and what each refusal looks like.
 *
 * `fetch` is stubbed and the real `apiFetch` runs underneath, so these assert
 * the request this module actually makes - path, method, bearer, and the
 * absence of a body - rather than a mock of itself.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "@/lib/api/client";
import { mintStreamTicket, type StreamTicket } from "@/lib/api/realtime";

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

/** The path, without the configured origin. */
function path(url: string): string {
  return url.replace(/^https?:\/\/[^/]+/, "");
}

const TICKET: StreamTicket = {
  ticket: "aaaa.bbbb.a-secret-nobody-should-log",
  expires_at: "2026-12-03T09:01:00Z",
  project_id: "p-1",
  stream_path: "/v1/ws/projects/p-1",
};

function problem(status: number, detail: string): object {
  return {
    type: "https://docs.agentworld.dev/errors/refused",
    title: "Refused",
    status,
    detail,
    instance: "req_abc123",
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("mintStreamTicket", () => {
  it("posts to the project's ws-ticket route with the bearer and no body", () => {
    const { calls } = stubFetch(201, TICKET);

    return mintStreamTicket("token-1", "p-1").then((ticket) => {
      expect(calls).toHaveLength(1);
      expect(path(calls[0]?.url ?? "")).toBe("/v1/projects/p-1/ws-ticket");
      expect(calls[0]?.init.method).toBe("POST");
      expect(calls[0]?.init.headers?.["authorization"]).toBe("Bearer token-1");
      // No body, so no content-type either: the route takes none, and sending
      // `{}` would be inventing a request shape.
      expect(calls[0]?.init.body).toBeUndefined();
      expect(calls[0]?.init.headers?.["content-type"]).toBeUndefined();
      expect(ticket).toEqual(TICKET);
    });
  });

  it("returns the stream path the API chose rather than one built here", async () => {
    stubFetch(201, { ...TICKET, stream_path: "/v2/elsewhere/p-1" });

    const ticket = await mintStreamTicket("token-1", "p-1");

    // The API returns the path so a client cannot be pinned to a URL shape.
    // Reading it back is what keeps that true.
    expect(ticket.stream_path).toBe("/v2/elsewhere/p-1");
  });

  it("turns a 404 for a project the caller cannot see into a typed error", async () => {
    stubFetch(404, problem(404, "Project not found"));

    const error = await mintStreamTicket("token-1", "nope").catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ApiError);
    const api = error as ApiError;
    // 404 rather than 403, so a refusal never reveals that the id is real.
    expect(api.problem.status).toBe(404);
    expect(api.requestId).toBe("req_abc123");
    expect(api.isRetryable).toBe(false);
  });

  it("passes a status through without interpreting it", async () => {
    // Plumbing rather than a scenario: 403 is unreachable on this route for a
    // signed-in user - `realtime.subscribe` is `viewer`, the floor, so every
    // member passes and a non-member 404s at the project lookup first. What is
    // asserted is that this module invents no mapping of its own.
    stubFetch(403, problem(403, "Refused"));

    const error = (await mintStreamTicket("token-1", "p-1").catch(
      (caught: unknown) => caught,
    )) as ApiError;

    expect(error.problem.status).toBe(403);
    expect(error.isRetryable).toBe(false);
  });

  it("marks a 429 or a 503 retryable on the error object", async () => {
    for (const status of [429, 503]) {
      stubFetch(status, problem(status, "Try again"));
      const error = (await mintStreamTicket("token-1", "p-1").catch(
        (caught: unknown) => caught,
      )) as ApiError;
      expect(error.isRetryable, `status ${status}`).toBe(true);
    }
  });

  // `isRetryable` lives on `ApiError` and does not survive the server action,
  // which carries `status` instead - see `ws-ticket-actions.test.ts`. So a
  // reconnect decides from the status, not from this flag.
});
