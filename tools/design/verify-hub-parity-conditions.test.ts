import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { verifyHubParity } from "./hub-parity/inventory.ts";
import {
  copyParity,
  editCase,
  editWorkflows,
  PARITY,
  REPO_ROOT,
  removeParityCopies,
} from "./hub-parity/parity-copies.ts";
import type { Timing } from "./hub-parity/timing.ts";

afterEach(removeParityCopies);

describe("hub parity record conditions", () => {
  test("a retirement must name an existing design section", () => {
    const dir = copyParity();
    editWorkflows(dir, (list) =>
      list.map((w) =>
        w.id === "cli:dispatch"
          ? {
              ...w,
              retirement: "design/hub-protocol/catalog.md#no-such-section",
            }
          : w,
      ),
    );
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "cli:dispatch: retirement design/hub-protocol/catalog.md#no-such-section names no design section",
    );
  });

  test("removing the overlap case leaves a required condition uncovered", () => {
    const dir = copyParity();
    editWorkflows(dir, (list) =>
      list.map((w) => ({
        ...w,
        ...(w.cases
          ? { cases: w.cases.filter((c) => c !== "overlap-takeover") }
          : {}),
      })),
    );
    rmSync(join(dir, "cases", "overlap-takeover.json"));
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "no case exercises overlap-takeover",
    );
  });

  test("removing a review case names the condition nothing shows any more", () => {
    const dir = copyParity();
    rmSync(join(dir, "review-cases", "overflow.json"));
    expect(verifyHubParity(REPO_ROOT, dir)).toEqual([
      "no passing review case shows: overflow past two hundred threads",
    ]);
  });

  test("every scenario's wall time is collected on request", () => {
    const timings: Timing[] = [];
    verifyHubParity(REPO_ROOT, PARITY, timings);
    const scenarios = timings.map((t) => t.scenario);
    expect(scenarios).toContain("workflow/pickup");
    expect(scenarios).toContain("review/overflow");
  });

  test("an overlap case must inherit a writer, a hold and an uncertain effect", () => {
    const dir = copyParity();
    editCase(dir, "overlap-takeover", (c) => {
      if (c.prior) c.prior.holds = [];
    });
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "case overlap-takeover: an overlap case needs a prior writer, an active hold and an uncertain effect",
    );
  });
});
