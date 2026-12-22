import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  evidenceProblems,
  FIXTURE_PATH,
  type ReplayFixture,
  verdictOf,
} from "./generate-hub-replay.ts";
import {
  canonicalJson,
  loadReplayCasesSync,
  type ReplayCase,
  safeCaseFor,
} from "./hub-replay/cases.ts";
import {
  compareModels,
  exitFailure,
  firstDifference,
  type QuintStep,
  runQuintReplay,
  stepsFromTrace,
} from "./hub-replay/quint.ts";
import { QuintReplayError, readDecision } from "./hub-replay/quint-encode.ts";

const root = resolve(import.meta.dir, "../..");
const cases = loadReplayCasesSync(root);
const fixture: ReplayFixture = JSON.parse(
  await Bun.file(resolve(root, FIXTURE_PATH)).text(),
);
const copy = (): ReplayFixture => structuredClone(fixture);
const firstCase = (f: ReplayFixture) => {
  const entry = f.cases[0];
  if (!entry) throw new Error("fixture has no cases");
  return entry;
};

function leanAsQuint(): QuintStep[][] {
  return structuredClone(
    cases.map((c) =>
      c.steps.map(({ decision, state }) => ({ decision, state })),
    ),
  );
}

describe("the recorded Quint evidence", () => {
  test("matches the tree", () => {
    expect(evidenceProblems(root)).toEqual([]);
  });

  test("is stale when the model digest changed", () => {
    const stale = { ...copy(), modelSha256: "0".repeat(64) };
    expect(evidenceProblems(root, stale).join("\n")).toContain("model digest");
  });

  test("is stale when the cases digest changed", () => {
    const stale = { ...copy(), casesSha256: "0".repeat(64) };
    expect(evidenceProblems(root, stale).join("\n")).toContain("cases digest");
  });

  test("is stale when the pinned Quint version moved", () => {
    const stale = { ...copy(), quint: "0.0.1" };
    expect(evidenceProblems(root, stale).join("\n")).toContain("Quint 0.0.1");
  });

  test("names a missing case", () => {
    const broken = copy();
    const dropped = broken.cases.shift();
    expect(evidenceProblems(root, broken)).toContain(
      `The fixture has no case ${dropped?.name}.`,
    );
  });

  test("names a case recorded twice", () => {
    const twice = copy();
    const again = structuredClone(firstCase(twice));
    again.steps = again.steps.map(() => "0".repeat(64));
    twice.cases.push(again);
    expect(evidenceProblems(root, twice)).toContain(
      `The fixture holds ${again.name} twice.`,
    );
  });

  test("names a missing step", () => {
    const broken = copy();
    firstCase(broken).steps.pop();
    const last = firstCase(broken).steps.length;
    expect(evidenceProblems(root, broken).join("\n")).toContain(
      `missing step ${last} of ${firstCase(broken).name}`,
    );
  });

  test("names a changed step digest", () => {
    const broken = copy();
    firstCase(broken).steps[1] = "f".repeat(64);
    expect(evidenceProblems(root, broken).join("\n")).toContain(
      `Step 1 of ${firstCase(broken).name} differs from Lean's answer`,
    );
  });
});

describe("an unreadable fixture", () => {
  const problemsWith = (text: string | undefined) => {
    const at = mkdtempSync(join(tmpdir(), "jig-replay-fixture-"));
    try {
      const path = join(at, FIXTURE_PATH);
      mkdirSync(dirname(path), { recursive: true });
      if (text !== undefined) writeFileSync(path, text);
      return evidenceProblems(at).join("\n");
    } finally {
      rmSync(at, { recursive: true, force: true });
    }
  };

  test("keeps the reason it cannot be read", () => {
    expect(problemsWith(undefined)).toContain("ENOENT");
    expect(problemsWith("{ not json")).toMatch(/unreadable \(.*JSON/);
  });

  test("does not hide a disagreement between Lean and Quint", () => {
    const answers = leanAsQuint();
    const step = answers[0]?.[0];
    if (!step) throw new Error("no step");
    const quint = { version: "0", elapsedMs: 0, cases: answers };
    expect(verdictOf(cases, quint, "missing")).toBeUndefined();
    step.state.quarantine = !step.state.quarantine;
    expect(verdictOf(cases, quint, "missing")).toMatchObject({
      against: "lean",
      first: { case: cases[0]?.name, step: 0, facet: "state" },
    });
  });

  test("a stale recorded step is reported against the fixture", () => {
    const broken = copy();
    firstCase(broken).steps[1] = "f".repeat(64);
    const quint = { version: "0", elapsedMs: 0, cases: leanAsQuint() };
    expect(verdictOf(cases, quint, fixture)).toBeUndefined();
    expect(verdictOf(cases, quint, broken)).toMatchObject({
      against: "fixture",
      first: { step: 1 },
    });
  });
});

describe("a Quint process that gives no answer", () => {
  test("is a timeout only when its time ran out", () => {
    const late = exitFailure(
      { exitCode: null, signalCode: "SIGTERM", exitedDueToTimeout: true },
      "log",
    );
    expect(late).toMatchObject({ code: "quint-timeout" });
    const killed = exitFailure(
      { exitCode: null, signalCode: "SIGKILL" },
      "log",
    );
    expect(killed).toMatchObject({ code: "quint-run-failed" });
    expect(killed?.message).toContain("the signal SIGKILL");
    expect(exitFailure({ exitCode: 3 }, "log")?.message).toContain(
      "exited with 3",
    );
    expect(exitFailure({ exitCode: 0 }, "log")).toBeUndefined();
  });
});

describe("reading a Quint trace", () => {
  test("rejects a decision kind it does not know", () => {
    expect(() => readDecision({ kind: "mystery" })).toThrow(
      /decision kind "mystery"/,
    );
  });

  test("rejects the model's own unknown-operation decision", () => {
    expect(() => readDecision({ kind: "unknown-operation" })).toThrow(
      QuintReplayError,
    );
  });

  test("rejects an empty trace", () => {
    expect(() => stepsFromTrace({ states: [] }, cases)).toThrow(/empty/);
  });

  test("rejects a short or long trace", () => {
    const total = cases.reduce((n, c) => n + c.steps.length, 0);
    const short = { states: Array.from({ length: total }, () => ({})) };
    const long = { states: Array.from({ length: total + 2 }, () => ({})) };
    expect(() => stepsFromTrace(short, cases)).toThrow(/steps/);
    expect(() => stepsFromTrace(long, cases)).toThrow(/steps/);
  });

  test("rejects a step out of order", () => {
    const total = cases.reduce((n, c) => n + c.steps.length, 0);
    const states = Array.from({ length: total + 1 }, () => ({
      "m::caseIndex": 1,
      "m::stepIndex": 0,
    }));
    expect(() => stepsFromTrace({ states }, cases)).toThrow(
      /skipped or repeated/,
    );
  });

  test("rejects a case with no steps", () => {
    const empty: ReplayCase = {
      ...structuredClone(cases[0] as ReplayCase),
      steps: [],
    };
    expect(() => stepsFromTrace({ states: [{}] }, [empty])).toThrow(/no steps/);
  });
});

describe("comparing Quint with Lean", () => {
  test("finds no difference between identical answers", () => {
    expect(compareModels(cases, leanAsQuint())).toEqual([]);
  });

  test("reports a changed decision", () => {
    const quint = leanAsQuint();
    const step = quint[0]?.[0];
    if (!step) throw new Error("no step");
    step.decision = { kind: "refused", code: "not-found", catalogCode: true };
    const found = compareModels(cases, quint);
    expect(found.map((d) => `${d.case}:${d.step}:${d.facet}`)).toEqual([
      `${cases[0]?.name}:0:decision`,
    ]);
  });

  test("reports a changed state field", () => {
    const quint = leanAsQuint();
    const step = quint[0]?.[0];
    if (!step) throw new Error("no step");
    step.state.quarantine = !step.state.quarantine;
    const found = compareModels(cases, quint);
    expect(found).toHaveLength(1);
    expect(found[0]?.facet).toBe("state");
    expect(firstDifference(found[0]?.lean, found[0]?.quint)).toStartWith(
      "quarantine:",
    );
  });

  test("reports a missing quint case as a difference", () => {
    expect(compareModels(cases, []).length).toBeGreaterThan(0);
  });
});

describe("the Lean controls", () => {
  const controls = cases.filter((c) => c.fault !== "none");

  test("hold one control per seeded fault", () => {
    expect(controls.map((c) => c.fault).sort()).toEqual([
      "anyGrant",
      "bareReadSettles",
      "regrantOnRecover",
      "rivalAfterExpiry",
    ]);
  });

  for (const control of controls)
    test(`${control.fault} differs from its safe case at some step`, () => {
      const safe = safeCaseFor(control, cases);
      const at = control.steps.findIndex(
        (s, i) =>
          canonicalJson([s.decision, s.state]) !==
          canonicalJson([safe.steps[i]?.decision, safe.steps[i]?.state]),
      );
      expect(at).toBeGreaterThanOrEqual(0);
    });

  test("a control without a safe case throws", () => {
    const control = controls[0] as ReplayCase;
    expect(() =>
      safeCaseFor(
        control,
        cases.filter((c) => c.fault !== "none" || c.name === "none"),
      ),
    ).toThrow(/No fault-free case/);
  });
});

describe("real Quint", () => {
  test.skipIf(process.env.JIG_REQUIRE_APALACHE !== "1")(
    "decides every case as Lean does",
    async () => {
      const run = await runQuintReplay(root, cases);
      expect(compareModels(cases, run.cases)).toEqual([]);
    },
    120_000,
  );
});
