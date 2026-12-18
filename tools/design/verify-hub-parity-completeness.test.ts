import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { verifyHubParity } from "./hub-parity/inventory.ts";
import {
  copyParity,
  editWorkflows,
  REPO_ROOT,
  removeParityCopies,
} from "./hub-parity/parity-copies.ts";

afterEach(removeParityCopies);

describe("hub parity record completeness", () => {
  test("every supported workflow maps to a passing case or a retirement", () => {
    expect(verifyHubParity(REPO_ROOT)).toEqual([]);
  });

  test("removing a workflow's entry fails the completeness check", () => {
    const dir = copyParity();
    editWorkflows(dir, (list) => list.filter((w) => w.id !== "skill:followup"));
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "skill:followup is supported by the release but has no parity entry",
    );
  });

  test("removing a dispatcher action's entry fails the completeness check", () => {
    const dir = copyParity();
    editWorkflows(dir, (list) =>
      list.filter((w) => w.id !== "dispatcher:red-base"),
    );
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      'dispatcher action "Red-base detection & check (`red-base-check`)" needs exactly one parity entry',
    );
  });

  test("removing a mapped case fails the completeness check", () => {
    const dir = copyParity();
    rmSync(join(dir, "cases", "followup-settle.json"));
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "skill:followup: case followup-settle does not exist",
    );
  });

  test("an entry without a case or a retirement fails", () => {
    const dir = copyParity();
    editWorkflows(dir, (list) =>
      list.map((w) => (w.id === "skill:review" ? { ...w, cases: [] } : w)),
    );
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "skill:review: map it to cases or to a retirement, exactly one of the two",
    );
  });
});
