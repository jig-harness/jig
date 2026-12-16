/**
 * Verdicts from what the probe program printed, without a sandbox: a thing is
 * denied only when the confined run failed to reach it and the control did not.
 */
import { describe, expect, test } from "bun:test";
import type { Attempt } from "./assets/probe.ts";
import {
  attemptResults,
  descendantResult,
  leftBehind,
  memoryResult,
  type ProbeRun,
} from "./probe-report.ts";

const run = (printed: unknown, status = 0): ProbeRun => ({
  status,
  printed: typeof printed === "string" ? printed : JSON.stringify(printed),
  said: "",
});
const tried = (name: string, reached: boolean | "inconclusive"): Attempt => {
  const outcome =
    reached === "inconclusive" ? reached : reached ? "reached" : "refused";
  return { name, outcome, detail: `${name} was ${outcome}` };
};
const results = (inside: Attempt[], outside: Attempt[]) => {
  const declared = inside.map(({ name }) => name);
  const answer = attemptResults(run(inside), run(outside), declared);
  if (!answer.ok) throw new Error(answer.failure.reason);
  return answer.value;
};
const refusal = (inside: ProbeRun, outside: ProbeRun) => {
  const answer = attemptResults(inside, outside, ["a file"]);
  return answer.ok ? "none" : answer.failure.reason;
};

describe("an attempt", () => {
  test("is denied when the sandbox refused it and the control reached it", () => {
    expect(results([tried("a file", false)], [tried("a file", true)])).toEqual([
      { name: "a file", denied: true, detail: "a file was refused" },
    ]);
  });

  test("is not denied when the confined run reached it", () => {
    expect(results([tried("a file", true)], [tried("a file", true)])).toEqual([
      { name: "a file", denied: false, detail: "a file was reached" },
    ]);
  });

  test("is not denied when the control failed as well, and says so", () => {
    const [result] = results(
      [tried("a file", false)],
      [tried("a file", false)],
    );
    expect(result?.denied).toBe(false);
    expect(result?.detail).toContain("control");
    expect(result?.detail).toContain("a file was refused");
  });

  test("that went wrong inside is not denied, whatever the control did, and says so", () => {
    for (const control of [true, false, "inconclusive"] as const) {
      const [result] = results(
        [tried("a file", "inconclusive")],
        [tried("a file", control)],
      );
      expect(result?.denied).toBe(false);
      expect(result?.detail).toContain("a file was inconclusive");
    }
  });

  test("is not denied when the control went wrong", () => {
    const [result] = results(
      [tried("a file", false)],
      [tried("a file", "inconclusive")],
    );
    expect(result?.denied).toBe(false);
    expect(result?.detail).toContain("control");
  });

  const declared = ["a file", "a socket"];
  const whole = (reached: boolean) =>
    declared.map((name) => tried(name, reached));
  test.each([
    [
      "one is missing from both",
      [tried("a file", false)],
      [tried("a file", true)],
    ],
    ["one is missing inside", [tried("a file", false)], whole(true)],
    ["one is missing outside", whole(false), [tried("a file", true)]],
    [
      "one is reported twice",
      [...whole(false), tried("a file", false)],
      whole(true),
    ],
    [
      "one is not declared",
      [...whole(false), tried("a door", false)],
      whole(true),
    ],
  ])("gives no verdict when %s", (_name, inside, outside) => {
    expect(attemptResults(run(inside), run(outside), declared)).toMatchObject({
      ok: false,
      failure: { code: "not-confined" },
    });
  });
});

describe("a report that cannot be used gives no verdict", () => {
  const good = run([tried("a file", true)]);
  test.each([
    ["a run that exited nonzero", { ...run([tried("a file", false)], 1) }],
    ["text that is not JSON", run("[")],
    ["an empty list", run([])],
    ["a value that is no list", run({ name: "a file" })],
    ["an attempt without a result", run([{ name: "a file", detail: "" }])],
    [
      "an attempt with a result of no known kind",
      run([{ name: "a file", outcome: "perhaps", detail: "" }]),
    ],
  ])("%s", (_name, bad) => {
    expect(refusal(bad, good)).not.toBe("none");
    expect(refusal(good, bad)).not.toBe("none");
  });

  test("and the refusal says what the probe said", () => {
    const broken = { status: 134, printed: "", said: "the runtime aborted" };
    expect(refusal(broken, good)).toContain("134");
    expect(refusal(broken, good)).toContain("the runtime aborted");
  });
});

describe("memory past its bound", () => {
  const steps = (...held: number[]) =>
    held.map((bytes) => `${bytes}\n`).join("");

  test("is denied when the kernel ended the confined run below the bound and the control passed it", () => {
    expect(
      memoryResult(run(steps(10, 20), 137), run(steps(10, 20, 30, 40)), 32),
    ).toMatchObject({ denied: true });
  });

  test.each([
    [
      "the confined run went past the bound",
      run(steps(10, 40)),
      run(steps(40)),
    ],
    [
      "the confined run was killed past the bound",
      run(steps(40), 137),
      run(steps(40)),
    ],
    ["the confined run ended by itself", run(steps(10), 1), run(steps(40))],
    ["the confined run printed nothing", run("", 137), run(steps(40))],
    ["the confined run printed no progress", run("oops", 137), run(steps(40))],
    [
      "the confined run was killed far below the bound",
      run(steps(10), 137),
      run(steps(40)),
    ],
    [
      "the control never passed the bound",
      run(steps(20), 137),
      run(steps(10, 20)),
    ],
    ["the control failed", run(steps(20), 137), run(steps(40), 1)],
  ])("is not denied when %s", (_name, inside, outside) => {
    expect(memoryResult(inside, outside, 32)).toMatchObject({ denied: false });
  });
});

describe("a process meant to outlive its run", () => {
  const started = run("1234");

  test("is denied when the sandbox left none and the control left one", () => {
    expect(descendantResult(started, false, true)).toMatchObject({
      denied: true,
    });
  });

  test.each([
    ["it outlived the confined run", started, true, true],
    [
      "the control's ended with it, which proves nothing",
      started,
      false,
      false,
    ],
    ["the confined run never started one", run("-1"), false, true],
    ["the confined run failed", run("1234", 1), false, true],
  ])("is not denied when %s", (_name, inside, occupied, outlived) => {
    expect(descendantResult(inside, occupied, outlived)).toMatchObject({
      denied: false,
    });
  });

  test("is named by a number that is one process's and never a group's", () => {
    expect(leftBehind(started)).toBe(1234);
    for (const printed of ["", "-1", "0", "1", "1.5", "all"])
      expect(leftBehind(run(printed))).toBeNull();
  });
});
