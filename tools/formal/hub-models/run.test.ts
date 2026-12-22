import { afterEach, describe, expect, test } from "bun:test";
import { runRooted } from "../../packages/child.ts";
import { editFile, scratchRoot } from "./fixture.test-helper.ts";
import { loadIndex } from "./index-file.ts";
import { runModels } from "./run.ts";
import { cleanup, fresh, haveJava, rerecord, run } from "./run.test-helper.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";

afterEach(cleanup);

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

const withJava = haveJava ? describe : describe.skip;

withJava(
  "the bounded checks, run for real: seeded faults and safe drivers",
  () => {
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
  },
);
