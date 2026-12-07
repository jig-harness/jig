import { describe, expect, it } from "bun:test";
import {
  policyReason,
  parseStartPolicy,
} from "../../shared/priorities/start-policy.ts";
import { item } from "../../shared/__tests__/priorities-fixtures.ts";

describe("unallocated start policy", () => {
  it("refuses a list in the priority floor", () => {
    expect(
      parseStartPolicy({ unallocated: { priority: ["high"] } }, "test").ok,
    ).toBe(false);
  });

  it("holds all work or admits only matching high priority bugs", () => {
    const hold = parseStartPolicy({ unallocated: "hold" }, "test");
    const limit = parseStartPolicy(
      { unallocated: { types: ["bug"], priority: "high" } },
      "test",
    );
    expect(
      hold.ok && policyReason(hold.value.unallocated ?? "start", item("#1")),
    ).toContain("hold");
    expect(
      limit.ok &&
        policyReason(limit.value.unallocated ?? "start", {
          ...item("#2"),
          type: "bug",
          priority: 3,
        }),
    ).toContain("priority");
    expect(
      limit.ok &&
        policyReason(limit.value.unallocated ?? "start", {
          ...item("#3"),
          type: "bug",
          priority: 2,
        }),
    ).toBeNull();
  });
});
