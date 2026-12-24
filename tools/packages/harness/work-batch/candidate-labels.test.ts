/**
 * Work-batch reads the labels the tracker returns without regard to case: the
 * follow-up weight, the size and repository labels, and the revalidation line
 * name the same labels whatever their casing.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Candidate,
  rank,
  revalidationLine,
  run,
} from "../../../../packages/harness/src/skills/work-batch/candidates.ts";
import { catalog, fakeTracker, issue, policy, relabel } from "./helpers.ts";

const P = policy();
const base = issue("ENG-0").labels;
const opts = () => ({
  limit: P.maxItems,
  budget: P.pointBudget,
  claimed: new Set<string>(),
});
const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});
function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "work-batch-root-"));
  scratch.push(dir);
  return dir;
}
const ids = (cs: { identifier: string }[]) => cs.map((c) => c.identifier);

describe("labels in any case", () => {
  it("adds the follow-up weight for a label whose casing differs", () => {
    const [c] = rank(
      [issue("ENG-1", { labels: [...base, "PR-FOLLOWUP"] })],
      P,
      [],
    );
    expect(c?.score).toBe(1 + 3);
    expect(c?.reasons).toContain("review follow-up (+3)");
  });

  it("recognises a size label and another repository's label in any case", async () => {
    const tracker = fakeTracker([
      issue("ENG-1", { labels: relabel(base, ["small"], ["LARGE"]) }),
      issue("ENG-2", { labels: relabel(base, ["small"], ["SMALL"]) }),
      issue("ENG-3", { labels: relabel(base, ["small", "web"], ["API"]) }),
    ]);
    const p = await run(tracker, catalog(), P, "billing", opts(), root());
    expect(ids(p.candidates)).toEqual(["ENG-2"]);
    expect(ids(p.labellingGaps)).toEqual([]);
  });

  it("prints type and repository labels in another case", () => {
    const candidate = (labels: string[]): Candidate => ({
      identifier: "ENG-1",
      title: "Fix ENG-1",
      url: null,
      size: "small",
      points: 2,
      priority: 3,
      type: "bug",
      createdAt: "2026-01-01T00:00:00Z",
      assignee: { id: "u1", name: "Sam" },
      state: { id: "s-b", name: "Backlog", type: "backlog" },
      labels,
      score: 1,
      reasons: ["small (+1)"],
    });
    expect(
      revalidationLine(
        candidate(["area:billing", "BUG", "domain:payments", "small", "WEB"]),
        P,
      ),
    ).toContain("type: BUG | repo: WEB");
  });
});
