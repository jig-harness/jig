import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CheckSpec,
  judge,
  planIndex,
  reproduceCommand,
  traceProblem,
} from "./checks.ts";
import { loadIndex } from "./index-file.ts";
import { REPO } from "./fixture.test-helper.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const base: CheckSpec = {
  rule: "r",
  id: "c",
  kind: "safety",
  model: "formal/quint/hub/x.qnt",
  modelSha256: "0",
  step: "step",
  invariant: "inv",
  maxSteps: 8,
  expect: "holds",
};
const ran = { code: 0, timedOut: false, reported: true };
const HELD = "[ok] No violation found (10ms).\n";
const VIOLATED =
  "[violation] Found an issue (10ms).\n  ❌ inv\nerror: found a counterexample\n";

function trace(contents: string): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-trace-"));
  dirs.push(dir);
  const path = join(dir, "t.itf.json");
  writeFileSync(path, contents);
  return path;
}
const good = () => trace(JSON.stringify({ states: [{}, {}] }));
const NONE = join(tmpdir(), "jig-no-such-trace.json");

describe("the verdict of one run", () => {
  test("a safety property that holds passes", () => {
    expect(judge(base, { ...ran, output: HELD }, NONE, 1000).outcome).toBe(
      "pass",
    );
  });

  test("a safety property the safe driver violates fails and says so", () => {
    const verdict = judge(
      base,
      { ...ran, code: 1, output: VIOLATED },
      good(),
      1000,
    );
    expect(verdict.outcome).toBe("fail");
    expect(verdict.reason).toContain("violated by the safe driver");
  });

  test("a seeded fault that is caught passes", () => {
    const fault: CheckSpec = { ...base, kind: "fault", expect: "violation" };
    expect(
      judge(fault, { ...ran, code: 1, output: VIOLATED }, good(), 1000).outcome,
    ).toBe("pass");
  });

  test("a seeded fault the bound does not reach fails", () => {
    const fault: CheckSpec = { ...base, kind: "fault", expect: "violation" };
    const verdict = judge(fault, { ...ran, output: HELD }, NONE, 1000);
    expect(verdict.outcome).toBe("fail");
    expect(verdict.reason).toContain("seeded fault not caught");
  });

  test("a witness that never completes fails", () => {
    const witness: CheckSpec = {
      ...base,
      kind: "witness",
      expect: "violation",
    };
    const verdict = judge(witness, { ...ran, output: HELD }, NONE, 1000);
    expect(verdict.reason).toContain("no run completes useful work");
  });

  test("a timeout fails", () => {
    const verdict = judge(
      base,
      { code: null, timedOut: true, reported: false, output: "" },
      NONE,
      1000,
    );
    expect(verdict.outcome).toBe("fail");
    expect(verdict.reason).toContain("timed out after 1000 ms");
  });

  test("a run that reported no status is inconclusive", () => {
    expect(
      judge(
        base,
        { code: null, timedOut: false, reported: false, output: HELD },
        NONE,
        1000,
      ).reason,
    ).toContain("inconclusive");
  });

  test("a checker crash is not a violation, even when it exits non-zero", () => {
    const fault: CheckSpec = { ...base, kind: "fault", expect: "violation" };
    const verdict = judge(
      fault,
      { ...ran, code: 1, output: "error: Apalache crashed\n" },
      NONE,
      1000,
    );
    expect(verdict.outcome).toBe("fail");
    expect(verdict.reason).toContain("inconclusive");
  });

  test("a violation of another property is not the seeded one", () => {
    const fault: CheckSpec = { ...base, kind: "fault", expect: "violation" };
    const other =
      "[violation] Found an issue\n  ❌ other\nerror: found a counterexample\n";
    expect(
      judge(fault, { ...ran, code: 1, output: other }, good(), 1000).outcome,
    ).toBe("fail");
  });

  test("a deadlock is inconclusive for every kind of check", () => {
    for (const expect_ of ["holds", "violation"] as const) {
      const verdict = judge(
        { ...base, expect: expect_ },
        { ...ran, code: 1, output: "error: reached a deadlock\n" },
        NONE,
        1000,
      );
      expect(verdict.outcome).toBe("fail");
      expect(verdict.reason).toContain("deadlock");
    }
  });

  test("a counterexample with no trace file fails", () => {
    const fault: CheckSpec = { ...base, kind: "fault", expect: "violation" };
    expect(
      judge(fault, { ...ran, code: 1, output: VIOLATED }, NONE, 1000).reason,
    ).toContain("wrote no counterexample trace");
  });

  test("an empty or malformed trace is not evidence", () => {
    expect(traceProblem(trace(""))).toContain("wrote no counterexample trace");
    expect(traceProblem(trace("not json"))).toContain("not JSON");
    expect(traceProblem(trace(JSON.stringify({ states: [{}] })))).toContain(
      "fewer than two states",
    );
    expect(traceProblem(good())).toBeUndefined();
  });

  test("a missing checker is reported as such", () => {
    const verdict = judge(
      base,
      {
        code: null,
        timedOut: false,
        reported: true,
        output: "",
        startError: "ENOENT",
      },
      NONE,
      1000,
    );
    expect(verdict.reason).toContain("could not start");
  });
});

describe("the plan of the committed index", () => {
  const index = loadIndex(REPO).index;
  if (index === undefined) throw new Error("the committed index must load");

  test("checks every safety property, every seeded fault and a witness per rule", () => {
    const plan = planIndex(index);
    for (const rule of index.rules) {
      const own = plan.filter((c) => c.rule === rule.id);
      expect(
        own.filter((c) => c.kind === "safety").map((c) => c.invariant),
      ).toEqual([...rule.safety]);
      expect(own.filter((c) => c.kind === "fault")).toHaveLength(
        rule.faults.length,
      );
      expect(own.filter((c) => c.kind === "witness")).toHaveLength(1);
    }
  });

  test("declares a bound for every check and reproduces each by hand", () => {
    for (const check of planIndex(index)) {
      expect(check.maxSteps).toBeGreaterThan(0);
      expect(reproduceCommand(check, index)).toContain(
        `--max-steps=${check.maxSteps}`,
      );
      expect(reproduceCommand(check, index)).toContain(
        `@informalsystems/quint@${index.tools.quint}`,
      );
    }
  });

  test("selects the named rules only", () => {
    const plan = planIndex(index, new Set(["access"]));
    expect(new Set(plan.map((c) => c.rule))).toEqual(new Set(["access"]));
  });
});
