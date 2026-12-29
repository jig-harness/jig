import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CheckSpec,
  judge,
  planIndex,
  reproduceCommand,
  runCheck,
  shellQuote,
  traceProblem,
} from "./checks.ts";
import { loadIndex } from "./index-file.ts";
import { REPO } from "./fixture.test-helper.ts";
import {
  RULE_SHARDS,
  shardForFile,
  shardSelection,
} from "./run-rules-shards.test-helper.ts";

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
  module: "x",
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
/** An ITF trace as Apalache writes one, with `count` states. */
const itf = (count: number, vars = ["s"]) =>
  JSON.stringify({
    "#meta": { format: "ITF" },
    vars,
    states: Array.from({ length: count }, (_, index) => ({
      "#meta": { index },
      ...Object.fromEntries(vars.map((name) => [name, { n: index }])),
    })),
  });
const good = () => trace(itf(2));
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

  test("a longer property name that begins with the expected one is not the seeded one", () => {
    const fault: CheckSpec = { ...base, kind: "fault", expect: "violation" };
    const longer =
      "[violation] Found an issue\n  ❌ inv2\nerror: found a counterexample\n";
    expect(
      judge(fault, { ...ran, code: 1, output: longer }, good(), 1000).outcome,
    ).toBe("fail");
    const exact =
      "[violation] Found an issue\n  ❌ inv2\n  ❌ inv\nerror: found a counterexample\n";
    expect(
      judge(fault, { ...ran, code: 1, output: exact }, good(), 1000).outcome,
    ).toBe("pass");
  });

  test("a violation report under any exit status but the documented one is inconclusive", () => {
    const fault: CheckSpec = { ...base, kind: "fault", expect: "violation" };
    for (const code of [2, 99])
      expect(
        judge(fault, { ...ran, code, output: VIOLATED }, good(), 1000).outcome,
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
    expect(traceProblem(trace(itf(1)))).toContain("fewer than two states");
    expect(traceProblem(good())).toBeUndefined();
  });

  test("two empty states are not a counterexample", () => {
    const marker = { "#meta": { format: "ITF" } };
    expect(traceProblem(trace(JSON.stringify({ states: [{}, {}] })))).toContain(
      "ITF format marker",
    );
    expect(
      traceProblem(trace(JSON.stringify({ ...marker, states: [{}, {}] }))),
    ).toContain("names no state variables");
    expect(
      traceProblem(
        trace(JSON.stringify({ ...marker, vars: ["s"], states: [{}, {}] })),
      ),
    ).toContain("lacks a value for a declared variable");
    expect(
      traceProblem(
        trace(
          JSON.stringify({ ...marker, vars: ["s"], states: [{ s: 1 }, null] }),
        ),
      ),
    ).toContain("state 1");
  });
});

describe("a trace whose states only inherit the declared variable", () => {
  test("an inherited property name is not a value", () => {
    const marker = { "#meta": { format: "ITF" } };
    expect(
      traceProblem(
        trace(
          JSON.stringify({
            ...marker,
            vars: ["constructor"],
            states: [{}, {}],
          }),
        ),
      ),
    ).toContain("lacks a value for a declared variable");
  });
});

describe("the directory a check writes under", () => {
  test("a symbolic link on the way to the trace or work directory is refused", async () => {
    const root = mkdtempSync(join(tmpdir(), "jig-owned-"));
    const outside = mkdtempSync(join(tmpdir(), "jig-outside-"));
    dirs.push(root, outside);
    mkdirSync(join(root, "out"), { recursive: true });
    symlinkSync(outside, join(root, "out", "traces"));
    const loaded = loadIndex(REPO).index;
    if (loaded === undefined) throw new Error("index");
    await expect(
      runCheck(base, { root, outDir: "out", index: loaded, env: {} }, 1000),
    ).rejects.toThrow("symbolic link");
    // Nothing was created through the link.
    expect(existsSync(join(outside, "work"))).toBe(false);
    const linkedOut = mkdtempSync(join(tmpdir(), "jig-owned-"));
    dirs.push(linkedOut);
    symlinkSync(outside, join(linkedOut, "out"));
    await expect(
      runCheck(
        base,
        { root: linkedOut, outDir: "out", index: loaded, env: {} },
        1000,
      ),
    ).rejects.toThrow("resolves outside the repository");
  });
});

describe("the reproduction command", () => {
  test("quotes every value the index supplies", () => {
    const index = loadIndex(REPO).index;
    if (index === undefined) throw new Error("the committed index must load");
    const hostile: CheckSpec = {
      ...base,
      model: "formal/quint/hub/a b; touch pwned.qnt",
      module: "$(id)",
      invariant: "it's",
    };
    const command = reproduceCommand(hostile, index);
    expect(command).toContain("'formal/quint/hub/a b; touch pwned.qnt'");
    expect(command).toContain("'--main=$(id)'");
    expect(command).toContain(`'--invariant=it'\\''s'`);
    expect(shellQuote("plain-word_1.2/x")).toBe("plain-word_1.2/x");
    expect(shellQuote("")).toBe("''");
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

  test("the run-rules shards cover every committed rule and check without loss", () => {
    const dir = import.meta.dirname;
    const files = readdirSync(dir)
      .filter((name) => /^run-rules-.*\.test\.ts$/.test(name))
      .sort((a, b) => a.localeCompare(b));
    const declaredFiles = RULE_SHARDS.map((s) => s.file).sort((a, b) =>
      a.localeCompare(b),
    );
    expect(new Set(declaredFiles).size).toBe(RULE_SHARDS.length);
    expect(files).toEqual(declaredFiles);

    const byKey = new Map<string, CheckSpec>();
    for (const file of files) {
      const shard = shardForFile(file);
      const { index: shardIndex, ids } = shardSelection(index, shard);
      const checks = planIndex(shardIndex, new Set(ids));
      expect(checks.length, shard.file).toBeGreaterThan(ids.length * 3);
      for (const check of checks) {
        const key = `${check.rule}/${check.id}`;
        if (check.kind !== "witness") {
          expect(
            byKey.has(key),
            `duplicate check ${key} in ${shard.file}`,
          ).toBe(false);
        } else if (byKey.has(key)) {
          expect(byKey.get(key)).toEqual(check);
        }
        byKey.set(key, check);
      }
    }

    const full = planIndex(index);
    expect(byKey.size).toBe(full.length);
    for (const expected of full) {
      expect(byKey.get(`${expected.rule}/${expected.id}`)).toEqual(expected);
    }

    // A future rule appended to the index is picked up by exactly one open-tail shard.
    const firstRule = index.rules[0];
    if (firstRule === undefined) throw new Error("expected at least one rule");
    const extended = {
      ...index,
      rules: [...index.rules, { ...firstRule, id: "synthetic-future-rule" }],
    };
    const tailShards = RULE_SHARDS.filter((shard) =>
      shardSelection(extended, shard).ids.includes("synthetic-future-rule"),
    );
    expect(tailShards).toHaveLength(1);
    const tailShard = tailShards[0];
    if (tailShard === undefined)
      throw new Error("expected one open-tail shard");
    const tailSelection = shardSelection(extended, tailShard);
    expect(
      planIndex(tailSelection.index, new Set(["synthetic-future-rule"])),
    ).toEqual(planIndex(extended, new Set(["synthetic-future-rule"])));
  });

  test("shardForFile rejects an undeclared file and a duplicated row", () => {
    expect(() => shardForFile("run-rules-renamed.test.ts")).toThrow(
      /no RULE_SHARDS entry/,
    );
    const first = RULE_SHARDS[0];
    if (first === undefined) throw new Error("expected at least one shard");
    expect(() => shardForFile(first.file, [...RULE_SHARDS, first])).toThrow(
      /duplicate RULE_SHARDS entry/,
    );
  });
});
