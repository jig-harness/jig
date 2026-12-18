import { afterEach, describe, expect, test } from "bun:test";
import { editFile, editIndex, ruleOf } from "./fixture.test-helper.ts";
import { cleanup, fresh, haveJava, rerecord, run } from "./run.test-helper.ts";

afterEach(cleanup);

const withJava = haveJava ? describe : describe.skip;

withJava("the bounded checks, run for real: bounds and deadlocks", () => {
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
    // The deadlock itself fails the check, not some other end of the run.
    expect(
      failed.some((c) => /deadlock/.test(c.reason)),
      JSON.stringify(failed.map((c) => c.reason)),
    ).toBe(true);
  }, 120_000);
});
