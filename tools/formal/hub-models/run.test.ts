import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { runRooted } from "../../packages/child.ts";
import {
  editFile,
  editIndex,
  ruleOf,
  scratchRoot,
} from "./fixture.test-helper.ts";
import { loadIndex, refreshIndex, writeIndex } from "./index-file.ts";
import { runModels } from "./run.ts";
import { javaMajor } from "./server.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function fresh(): string {
  const root = scratchRoot();
  roots.push(root);
  return root;
}

/** Re-record the model digests after a deliberate edit, as a reviewer would. */
function rerecord(root: string): void {
  const index = loadIndex(root).index;
  if (index === undefined) throw new Error("index");
  writeIndex(root, refreshIndex(root, index, new Map()).index);
}

async function run(root: string, rules: string[]) {
  const index = loadIndex(root).index;
  if (index === undefined) throw new Error("index");
  return await runModels({
    root,
    index,
    env: process.env,
    outDir: ".context/hub-models",
    rules: new Set(rules),
    jobs: 4,
    selection: { mode: "named", rules, reason: "test" },
  });
}

describe("a run that cannot start", () => {
  test("without Java the run is not made, rather than passing", async () => {
    const root = fresh();
    const index = loadIndex(root).index;
    if (index === undefined) throw new Error("index");
    const outcome = await runModels({
      root,
      index,
      env: { PATH: "" },
      outDir: ".context/hub-models",
      jobs: 1,
      selection: { mode: "all", rules: [], reason: "test" },
    });
    expect(outcome.record).toBeUndefined();
    expect(outcome.couldNotRun).toContain("java");
  });

  test("a command past its deadline is ended and reported as timed out", async () => {
    const result = await runRooted(["sleep", "30"], {
      cwd: scratchRoot(),
      env: process.env,
      timeoutSec: 1,
    });
    expect(result.timedOut).toBe(true);
    expect(result.code === 0).toBe(false);
  });
});

const java = await javaMajor(process.env);
const haveJava = (java.major ?? 0) >= 21;
if (!haveJava && process.env.JIG_REQUIRE_APALACHE === "1")
  test("Java 21 is available for the model checks", () => {
    throw new Error(
      `the model checks need Java 21 and found none (${java.problem ?? java.major}); JIG_REQUIRE_APALACHE=1 makes a missing tool fail instead of skipping`,
    );
  });
const withJava = haveJava ? describe : describe.skip;

withJava("the bounded checks, run for real", () => {
  test("every rule gives its expected answer and the run is recorded", async () => {
    const root = fresh();
    const index = loadIndex(root).index;
    if (index === undefined) throw new Error("index");
    const outcome = await run(
      root,
      index.rules.map((r) => r.id),
    );
    expect(outcome.couldNotRun).toBeUndefined();
    const record = outcome.record;
    expect(record?.failed).toBe(0);
    expect(record?.passed).toBeGreaterThan(index.rules.length * 3);
    expect(record?.models.map((m) => m.rule).sort()).toEqual(
      index.rules.map((r) => r.id).sort(),
    );
    expect(record?.tools.quint).toBe(index.tools.quint);
    const written = JSON.parse(
      readFileSync(join(root, ".context/hub-models/run-record.json"), "utf8"),
    );
    expect(written.checks.length).toBe(record?.checks.length);
    for (const check of record?.checks ?? [])
      if (check.expect === "violation") {
        expect(check.trace).toBeDefined();
        expect(existsSync(join(root, check.trace ?? ""))).toBe(true);
      }
  }, 180_000);

  test("a seeded fault that no longer reaches its invariant fails", async () => {
    const root = fresh();
    editFile(root, "formal/quint/hub/instanceBoundary.qnt", (text) =>
      text.replace(
        "action sharedCache = any { compute(false), read(false, true), effect(true, true), revoke }",
        "action sharedCache = any { compute(true), read(true, true), effect(true, true), revoke }",
      ),
    );
    rerecord(root);
    const outcome = await run(root, ["instance-boundary"]);
    const failed =
      outcome.record?.checks.filter((c) => c.outcome === "fail") ?? [];
    expect(failed.map((c) => c.id)).toEqual(["fault-shared-cache"]);
    expect(failed[0]?.reason).toContain("seeded fault not caught");
    expect(outcome.record?.firstFailureMs).not.toBeNull();
  }, 120_000);

  test("a broken safe driver fails with a trace to reproduce it", async () => {
    const root = fresh();
    editFile(root, "formal/quint/hub/instanceBoundary.qnt", (text) =>
      text.replace(
        "action step = any { compute(true), read(true, true), effect(true, true), revoke }",
        "action step = any { compute(false), read(false, true), effect(true, true), revoke }",
      ),
    );
    rerecord(root);
    const outcome = await run(root, ["instance-boundary"]);
    const failed =
      outcome.record?.checks.filter((c) => c.outcome === "fail") ?? [];
    expect(failed.map((c) => c.id)).toContain("safe-noCrossInstance");
    const check = failed.find((c) => c.id === "safe-noCrossInstance");
    expect(check?.trace).toBeDefined();
    const states = JSON.parse(
      readFileSync(join(root, check?.trace ?? ""), "utf8"),
    ).states;
    expect(states.length).toBeGreaterThanOrEqual(2);
    expect(check?.reproduce).toContain("--invariant=noCrossInstance");
  }, 120_000);

  test("a bound too small to complete useful work or reach a fault fails", async () => {
    const root = fresh();
    editIndex(root, (i) => {
      ruleOf(i, "access").bounds.maxSteps = 3;
    });
    const outcome = await run(root, ["access"]);
    const failed = new Map(
      (outcome.record?.checks ?? [])
        .filter((c) => c.outcome === "fail")
        .map((c) => [c.id, c.reason]),
    );
    expect(failed.get("witness-completion")).toContain(
      "no run completes useful work",
    );
    expect(failed.get("fault-enabled-only")).toContain(
      "seeded fault not caught",
    );
  }, 120_000);

  test("a model that deadlocks inside its bound is inconclusive", async () => {
    const root = fresh();
    editFile(root, "formal/quint/hub/decisions.qnt", (text) =>
      text.replace(
        "action step = any { rest, apply(true), lateAnswer(false) }",
        "action step = all { s.open, apply(true) }",
      ),
    );
    rerecord(root);
    const outcome = await run(root, ["decisions"]);
    const failed = (outcome.record?.checks ?? []).filter(
      (c) => c.outcome === "fail",
    );
    expect(failed.length).toBeGreaterThan(0);
  }, 120_000);
});
