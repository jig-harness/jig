/**
 * `sync-plan-blocks` and a plan the planner wrote: a description that carries
 * the stamp of `/jig:plan-epic` is reported and left alone, so a relation a
 * person removed is re-planned there and not written back from the block.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hasPlannerStamp } from "../../../../packages/harness/src/shared/pickup/execution-plan.ts";
import { syncPlanBlocks } from "../../../../packages/harness/src/skills/do-item/lib/plan-blocks.ts";

const plan = readFileSync(
  join(import.meta.dirname, "fixtures", "linear-issue-execution-plan.md"),
  "utf8",
);
const STAMP =
  "`plan-epic:v2 planned=2026-09-26T10:00Z structure=0123456789ab render=ba9876543210`";

function tracker(description: string, written: string[]) {
  return {
    getIssue: async () => ({ identifier: "ENG-100", description }),
    listRelations: async () => [],
    relate: async (from: string, type: string, to: string) => {
      written.push(`${from} ${type} ${to}`);
    },
  } as never;
}

describe("the planner's stamp", () => {
  it("is found at the end of a section, and not in prose or an unstamped plan", () => {
    expect(hasPlannerStamp(`${plan}\n${STAMP}\n`)).toBe(true);
    expect(hasPlannerStamp(plan)).toBe(false);
    expect(hasPlannerStamp(`run ${STAMP} to see`)).toBe(false);
    expect(hasPlannerStamp("`plan-epic:v2 structure=zz render=yy`")).toBe(
      false,
    );
  });
});

describe("sync-plan-blocks on a stamped plan", () => {
  it("writes nothing and says why, on a real run and on a dry run", async () => {
    for (const dryRun of [false, true]) {
      const written: string[] = [];
      const report = await syncPlanBlocks(
        tracker(`${plan}\n${STAMP}\n`, written),
        "ENG-100",
        { dryRun },
      );
      expect(report.present).toBe(true);
      expect(report.stamped).toBe(true);
      expect(report.written).toEqual([]);
      expect(report.existing).toEqual([]);
      expect(report.reason).toContain("/jig:plan-epic ENG-100");
      expect(written).toEqual([]);
    }
  });

  it("still writes the dependency edges of a plan without the stamp", async () => {
    const written: string[] = [];
    const report = await syncPlanBlocks(tracker(plan, written), "ENG-100");
    expect(report.stamped).toBeUndefined();
    expect(written).toEqual(["ENG-1 blocks ENG-3"]);
  });
});
