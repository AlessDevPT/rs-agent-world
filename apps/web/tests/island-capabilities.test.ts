/**
 * Who the island offers a write to.
 *
 * The ranks are the ones the page computes: looking is every member,
 * arranging and configuring are `member`. The API remains the authority;
 * these only decide what the page is willing to draw.
 */

import { describe, expect, it } from "vitest";

import { islandAccess, islandCan } from "@/lib/island/capabilities";
import type { MemberRole } from "@/lib/api/tenancy";

const ROLES: readonly MemberRole[] = ["viewer", "member", "admin", "owner"];

describe("islandCan", () => {
  it("lets every role look, and only member and above arrange or configure", () => {
    expect(ROLES.map((role) => islandCan(role))).toEqual([
      { inspect: true, arrange: false, configure: false },
      { inspect: true, arrange: true, configure: true },
      { inspect: true, arrange: true, configure: true },
      { inspect: true, arrange: true, configure: true },
    ]);
  });

  it("names all three offers in the sentence the panel shows", () => {
    const viewer = islandAccess(islandCan("viewer"));
    const member = islandAccess(islandCan("member"));

    expect(viewer).toContain("Looking");
    expect(viewer).toContain("arranging needs the member role");
    expect(viewer).toContain("configuring needs the member role");
    expect(member).toContain("arranging is open");
    expect(member).toContain("configuring is open");
  });
});
