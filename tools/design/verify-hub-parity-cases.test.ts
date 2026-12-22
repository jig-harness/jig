import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { verifyHubParity } from "./hub-parity/inventory.ts";
import { fixtures, REPO_ROOT } from "./hub-parity/test-helpers.ts";

const { copyParity, editWorkflows, editCase, cleanup } = fixtures();

afterEach(cleanup);

describe("hub parity case coverage", () => {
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

  test("a mapped case must carry an event exercising the workflow", () => {
    const dir = copyParity();
    editCase(dir, "drive-round", (c) => {
      c.events = c.events.filter(
        (event) =>
          !(event.type === "exercise" && event.workflow === "skill:fix-ci"),
      );
      for (const event of c.events)
        event.via = (event.via ?? []).filter((w) => w !== "skill:fix-ci");
    });
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "skill:fix-ci: case drive-round has no event exercising it",
    );
  });

  test("removing a failure exercise fails the completeness check", () => {
    const dir = copyParity();
    editCase(dir, "drive-round", (c) => {
      c.events = c.events.filter(
        (event) =>
          !(
            event.type === "exercise" &&
            event.workflow === "skill:fix-ci" &&
            event.result === "the failure is in the base"
          ),
      );
    });
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      'skill:fix-ci: no case asserts its failure "the failure is in the base"',
    );
  });
});
