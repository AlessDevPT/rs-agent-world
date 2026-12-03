/**
 * The server action behind a live stream, and the two properties that make it
 * the right place for the mint.
 *
 * Mocked down to the two things an action cannot do in a test - resolve a
 * session and revalidate a route - with the real API client underneath and
 * `fetch` stubbed. So what these assert is the action's own behaviour: that it
 * asks for the session *every* time, that it hands the ticket back, that a
 * refusal arrives as an ordinary `ActionFailure` with the status that
 * distinguishes the two causes, and that it revalidates nothing.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/session", () => ({
  requireSession: vi.fn(async () => ({ token: "token-1", me: { workspaces: [] } })),
}));

import { revalidatePath } from "next/cache";

import { mintStreamTicketAction } from "@/app/actions";
import type { TicketResult } from "@/lib/realtime/client";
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

const TICKET = {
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

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("mintStreamTicketAction", () => {
  it("hands back the ticket the API minted", async () => {
    const { calls } = stubFetch(201, TICKET);

    const result = await mintStreamTicketAction("p-1");

    expect(result.ok).toBe(true);
    expect(result).toEqual({ ok: true, ticket: TICKET });
    expect(calls[0]?.init.headers?.["authorization"]).toBe("Bearer token-1");
  });

  it("returns something the socket client can be handed directly", async () => {
    stubFetch(201, TICKET);

    // The assertion is the parameter type, checked by `tsc`: S4's `mint`
    // option is typed `(projectId) => Promise<TicketResult>`, and that type
    // is structural rather than an import of this module - `client.ts` cannot
    // import a `"use server"` file. So this is what pins the two together,
    // and a field renamed on either side fails the typecheck.
    const accepts = (_result: TicketResult): void => undefined;

    const result = await mintStreamTicketAction("p-1");
    accepts(result);

    expect(result.ok).toBe(true);
  });

  it("reads the session again on every mint", async () => {
    // The reason this is an action and not a prop. A ticket is spent after one
    // connection and dead after sixty seconds, so a reconnect needs a fresh
    // one - and the token behind it may itself have been refreshed by
    // middleware since the page rendered. Asking again is the whole mechanism.
    stubFetch(201, TICKET);

    await mintStreamTicketAction("p-1");
    await mintStreamTicketAction("p-1");
    await mintStreamTicketAction("p-1");

    expect(vi.mocked(requireSession)).toHaveBeenCalledTimes(3);
  });

  it("revalidates nothing, because nothing a page renders has changed", async () => {
    stubFetch(201, TICKET);

    await mintStreamTicketAction("p-1");

    expect(vi.mocked(revalidatePath)).not.toHaveBeenCalled();
  });

  it("reports a 404 for a project the caller cannot see", async () => {
    stubFetch(404, problem(404, "Project not found"));

    const result = await mintStreamTicketAction("nope");

    expect(result).toEqual({
      ok: false,
      message: "Project not found",
      requestId: "req_abc123",
      field: undefined,
      status: 404,
      codes: undefined,
    });
  });

  it("carries a retryable status across, because isRetryable does not survive", async () => {
    // The only thing S4 gets to classify a refusal by. `ApiError.isRetryable`
    // exists but stops at the server boundary: `failure()` copies `status`,
    // `message`, `requestId`, `field` and `codes`, and nothing else - so a
    // reconnect that wants to tell "try again" from "give up" reads the
    // number.
    for (const status of [429, 500, 503]) {
      stubFetch(status, problem(status, "Try again"));
      const result = await mintStreamTicketAction("p-1");
      expect(result, `status ${status}`).toMatchObject({ ok: false, status });
    }
  });

  it("reports a failure the ticket call itself threw", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("fetch failed");
      }),
    );

    const result = await mintStreamTicketAction("p-1");

    // No status, which is the distinction worth keeping: a caller can tell
    // "the server said no" from "we never got there".
    //
    // **What this does not cover**, because `requireSession` is mocked here:
    // with the real one, an unreachable API fails at its own `GET /v1/me`
    // first and `requireSession` redirects rather than returning. So this is
    // the narrow case where that call succeeded and the ticket call did not -
    // the API going away between the two. The broader behaviour is in the
    // action's docstring and in the report, not in a test, because testing it
    // would mean testing `requireSession`.
    expect(result).toEqual({ ok: false, message: "fetch failed" });
  });

  it("logs nothing, because the only thing it holds is a credential", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    stubFetch(201, TICKET);

    await mintStreamTicketAction("p-1");
    await mintStreamTicketAction("p-1").catch(() => undefined);

    // A guard rather than an observation: `no-console` permits `warn` and
    // `error`, so a later edit could put the ticket in a log line, and a
    // ticket in a log is a ticket in a log aggregator.
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    warn.mockRestore();
    error.mockRestore();
  });
});
