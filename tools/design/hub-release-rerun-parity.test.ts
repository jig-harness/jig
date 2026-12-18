import { afterEach, describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Case, features, loadCases, runCase } from "./hub-parity/cases.ts";
import { type Workflow, verifyHubParity } from "./hub-parity/inventory.ts";
import { runModel } from "./hub-parity/model.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const PARITY = join(REPO_ROOT, "design", "hub-parity");
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function releaseRerunCase(): Case {
  const loaded = loadCases(join(PARITY, "cases")).get("release-rerun");
  if (!loaded) throw new Error("no case release-rerun");
  return loaded.case;
}

const enrollment = {
  targets: [{ id: "sandbox/app", receiver: "sandbox://app" }],
  grants: { coordinator: ["sandbox/app"], viewer: ["sandbox/app"] },
};

describe("the counted release re-run case", () => {
  test("passes against its baseline", () => {
    expect(runCase(releaseRerunCase())).toEqual([]);
  });

  for (const fault of ["ignoreOwnerGeneration", "ignoreRerunCount"] as const)
    test(`fails a candidate with ${fault}`, () => {
      expect(
        runCase(releaseRerunCase(), { [fault]: true }).length,
      ).toBeGreaterThan(0);
    });

  test("needs its refusals asserted beside the sent re-run", () => {
    const c = releaseRerunCase();
    expect(features(c).has("counted-release-rerun")).toBe(true);
    for (const e of c.events)
      if (e.type === "expect" && e.refused)
        e.refused = e.refused.filter((r) => !r.endsWith("!stale-generation"));
    expect(features(c).has("counted-release-rerun")).toBe(false);
  });

  test("is required: the parity record fails without it", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-hub-parity-"));
    temps.push(dir);
    cpSync(PARITY, dir, { recursive: true });
    rmSync(join(dir, "cases", "release-rerun.json"));
    const path = join(dir, "workflows.json");
    const record = JSON.parse(readFileSync(path, "utf8")) as {
      workflows: Workflow[];
    };
    record.workflows = record.workflows.map((w) =>
      w.id === "dispatcher:release-tag"
        ? {
            ...w,
            duties: ["settle the release"],
            failures: ["the tag is missing"],
            cases: ["followup-settle"],
          }
        : w,
    );
    writeFileSync(path, JSON.stringify(record));
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "no case exercises counted-release-rerun",
    );
  });
});

describe("counted release re-runs in the model", () => {
  test("a release first authorized on its second claim gets its re-run", () => {
    const observe = (at: number, revision: number, authorized: number) => ({
      type: "observe" as const,
      at,
      target: "sandbox/app",
      item: "release-3",
      revision,
      attempt: 2,
      task: "duty.release-tag" as const,
      state: "ready" as const,
      authorized,
    });
    const run = runModel({
      enrollment,
      events: [
        observe(0, 1, 1),
        {
          type: "rerun",
          at: 1,
          target: "sandbox/app",
          item: "release-3",
          attempt: 2,
          ownerGeneration: 1,
        },
      ],
    });
    expect(run.deliveries.map((d) => d.effect)).toContain(
      "forge.rerun-checks:sandbox/app#release-3@2",
    );
  });

  test("a held release sends no re-run", () => {
    const run = runModel({
      enrollment,
      events: [
        {
          type: "observe",
          at: 0,
          target: "sandbox/app",
          item: "release-3",
          revision: 1,
          task: "duty.release-tag",
          state: "ready",
          hold: true,
          authorized: 1,
        },
        {
          type: "rerun",
          at: 1,
          target: "sandbox/app",
          item: "release-3",
          attempt: 1,
          ownerGeneration: 1,
        },
      ],
    });
    expect(run.deliveries).toEqual([]);
    expect(run.outcome.receipts).toContainEqual({
      id: "forge.rerun-checks:sandbox/app#release-3@1!not-admitted",
      outcome: "refused",
    });
  });
});
