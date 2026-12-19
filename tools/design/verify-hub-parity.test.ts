import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { verifyHubParity } from "./hub-parity/inventory.ts";
import { fixtures, REPO_ROOT } from "./hub-parity/test-helpers.ts";

const { copyParity, editWorkflows, cleanup } = fixtures();

afterEach(cleanup);

describe("hub parity record", () => {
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
});
