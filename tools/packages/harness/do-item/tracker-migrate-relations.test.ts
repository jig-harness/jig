import { describe, expect, it } from "bun:test";
import { RELATION_OPERATIONS } from "../../../../packages/harness/src/skills/do-item/lib/relation-ops.ts";

describe("migrate-relations exit code", () => {
  const exitOf = RELATION_OPERATIONS["migrate-relations"]?.exitOf;

  it("exits 0 when only no-write-access markers were skipped", () => {
    expect(
      exitOf?.({
        unresolved: [],
        unmarked: [],
        skipped: [
          {
            issue: "#1",
            related: "#2",
            comment: "C1",
            reason: "no-write-access",
          },
        ],
      }),
    ).toBe(0);
  });

  it("exits 1 when a rate limit stopped the run", () => {
    expect(
      exitOf?.({
        stopped: {
          issue: "#1",
          related: ["#2"],
          reason: "secondary rate limit",
          retryAt: "2026-01-01T00:00:00.000Z",
        },
        unresolved: [],
        unmarked: [],
        skipped: [],
      }),
    ).toBe(1);
  });

  it("exits 1 when any marker could not be verified", () => {
    expect(
      exitOf?.({
        unresolved: [],
        unmarked: [],
        skipped: [
          {
            issue: "#1",
            related: "#2",
            comment: "C1",
            reason: "no-write-access",
          },
          {
            issue: "#1",
            related: "#3",
            comment: "C2",
            reason: "unverified",
          },
        ],
      }),
    ).toBe(1);
  });
});
