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
import {
  type Case,
  features,
  loadCases,
  parseCase,
  runCase,
} from "./hub-parity/cases.ts";
import { type Workflow, verifyHubParity } from "./hub-parity/inventory.ts";
import { runModel, workOf } from "./hub-parity/model.ts";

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

  for (const fault of [
    "ignoreOwnerGeneration",
    "ignoreRerunBudget",
    "ignoreRunExclusivity",
    "ignoreRunAttempt",
  ] as const)
    test(`fails a candidate with ${fault}`, () => {
      expect(
        runCase(releaseRerunCase(), { [fault]: true }).length,
      ).toBeGreaterThan(0);
    });

  test("refuses a run event, authorization or re-run that leaves out a required count", () => {
    for (const type of ["run", "authorize", "rerun"] as const) {
      const c = releaseRerunCase();
      const event = c.events.find((e) => e.type === type);
      if (event === undefined || !("runAttempt" in event))
        throw new Error(`no ${type} event`);
      delete (event as { runAttempt?: number }).runAttempt;
      expect(parseCase(JSON.stringify(c)).problems).toContain(
        `${type} at ${event.at}s has no runAttempt`,
      );
    }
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
  const observe = (facts: Record<string, unknown> = {}) => ({
    type: "observe" as const,
    at: 0,
    target: "sandbox/app",
    item: "release-3",
    revision: 1,
    task: "duty.release-tag" as const,
    state: "ready" as const,
    ...facts,
  });
  const authorize = (runId: number, runAttempt: number) => ({
    type: "authorize" as const,
    at: 1,
    target: "sandbox/app",
    item: "release-3",
    runId,
    runAttempt,
  });
  const rerun = (runId: number, runAttempt: number) => ({
    type: "rerun" as const,
    at: 1,
    target: "sandbox/app",
    item: "release-3",
    runId,
    runAttempt,
    ownerGeneration: 1,
  });

  test("each failed run of a release gets its own re-run", () => {
    const run = runModel({
      enrollment,
      events: [
        observe(),
        authorize(101, 1),
        authorize(102, 1),
        rerun(101, 1),
        rerun(102, 1),
      ],
    });
    expect(run.deliveries.map((d) => d.effect)).toEqual([
      "duty.release-tag:sandbox/app#release-3@1",
      "forge.rerun-checks:sandbox/app#release-3/run-101@1",
      "forge.rerun-checks:sandbox/app#release-3/run-102@1",
    ]);
  });

  test("a run with no counted authorization sends no re-run", () => {
    const run = runModel({ enrollment, events: [observe(), rerun(101, 1)] });
    expect(run.outcome.receipts).toContainEqual({
      id: "forge.rerun-checks:sandbox/app#release-3/run-101@1!not-authorized",
      outcome: "refused",
    });
  });

  test("a re-run counts against the release's work", () => {
    expect(workOf("forge.rerun-checks:sandbox/app#release-3/run-101@1")).toBe(
      "sandbox/app#release-3",
    );
  });

  test("a run the source shows past its authorized attempt sends no re-run for it", () => {
    const run = runModel({
      enrollment,
      events: [
        observe(),
        authorize(101, 1),
        { ...authorize(101, 2), type: "run" as const },
        rerun(101, 1),
      ],
    });
    expect(run.deliveries.map((d) => d.effect)).toEqual([
      "duty.release-tag:sandbox/app#release-3@1",
    ]);
    expect(run.outcome.receipts).toContainEqual({
      id: "forge.rerun-checks:sandbox/app#release-3/run-101@1!stale-attempt",
      outcome: "refused",
    });
  });

  test("a run's exclusivity holds across the repository's releases", () => {
    const run = runModel({
      enrollment,
      events: [
        observe(),
        observe({ item: "release-4" }),
        authorize(101, 1),
        rerun(101, 1),
        { ...authorize(101, 1), item: "release-4" },
        { ...rerun(101, 1), item: "release-4" },
      ],
    });
    expect(
      run.deliveries.filter((d) => d.effect.startsWith("forge.")).length,
    ).toBe(1);
    expect(run.outcome.receipts).toContainEqual({
      id: "forge.rerun-checks:sandbox/app#release-4/run-101@1!exclusivity-held",
      outcome: "refused",
    });
  });

  test("an authorization admits only its own release's re-run", () => {
    const run = runModel({
      enrollment,
      events: [
        observe(),
        observe({ item: "release-4" }),
        authorize(101, 1),
        { ...rerun(101, 1), item: "release-4" },
        rerun(101, 1),
      ],
    });
    expect(
      run.deliveries
        .map((d) => d.effect)
        .filter((effect) => effect.startsWith("forge.")),
    ).toEqual(["forge.rerun-checks:sandbox/app#release-3/run-101@1"]);
    expect(run.outcome.receipts).toContainEqual({
      id: "forge.rerun-checks:sandbox/app#release-4/run-101@1!not-authorized",
      outcome: "refused",
    });
  });

  test("a held release sends no re-run", () => {
    const run = runModel({
      enrollment,
      events: [observe({ hold: true }), authorize(101, 1), rerun(101, 1)],
    });
    expect(run.deliveries).toEqual([]);
    expect(run.outcome.receipts).toContainEqual({
      id: "forge.rerun-checks:sandbox/app#release-3/run-101@1!not-admitted",
      outcome: "refused",
    });
  });
});
