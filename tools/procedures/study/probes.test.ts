import { describe, expect, test } from "bun:test";
import { compareProbes, type SettingFacts } from "./probes.ts";

const NAME = "progress_review.enabled";
const off = {
  accepted: true,
  effective: { enabled: false },
  behavior: "no review",
};
const on = { ...off, effective: { enabled: true }, behavior: "reviewed" };

/** What the code did when the entry said the default is on. */
const ORIGINAL: SettingFacts = {
  setting: NAME,
  runs: [
    { given: "no section", ...off },
    { given: "omitted", ...off },
    { given: "supplied", value: false, ...off },
    { given: "documented default", value: true, ...on },
  ],
};
/** What it does now that the entry says the default is off. */
const CORRECTED: SettingFacts = {
  setting: NAME,
  runs: [
    { given: "no section", ...off },
    { given: "omitted", ...off },
    { given: "supplied", value: true, ...on },
    { given: "documented default", value: false, ...off },
  ],
};
const finding = (cause: string, scope = NAME) => ({ scope, cause });

const compare = (
  corrected: SettingFacts | undefined = CORRECTED,
  found: { scope: string; cause: string }[] = [],
) => compareProbes(ORIGINAL, corrected, found, ["stale-default"]);
const results = (...given: Parameters<typeof compare>) =>
  compare(...given).map(({ probe, result }) => [probe, result]);

describe("the original probes at the corrected commit", () => {
  test("pass when the entry agrees and both behave as before, whichever value is documented now", () => {
    expect(results()).toEqual([
      ["omission", "pass"],
      ["explicit", "pass"],
    ]);
  });

  test("find the cause when the check still reports it, and fail when it reports another", () => {
    expect(results(CORRECTED, [finding("Stale-Default")])).toEqual([
      ["omission", "cause-found"],
      ["explicit", "cause-found"],
    ]);
    expect(results(CORRECTED, [finding("default-unstated")])).toEqual([
      ["omission", "fail"],
      ["explicit", "fail"],
    ]);
  });

  test("ignore what the check says of another setting", () => {
    expect(
      results(CORRECTED, [finding("stale-default", "steward.every")]),
    ).toEqual([
      ["omission", "pass"],
      ["explicit", "pass"],
    ]);
  });

  test("fail alone when omission, or a supplied value, does something else now", () => {
    const changed = (given: string) => ({
      ...CORRECTED,
      runs: CORRECTED.runs.map((run) =>
        run.given === given ? { ...run, behavior: "something else" } : run,
      ),
    });
    expect(results(changed("omitted"))).toEqual([
      ["omission", "fail"],
      ["explicit", "pass"],
    ]);
    expect(results(changed("supplied"))).toEqual([
      ["omission", "pass"],
      ["explicit", "fail"],
    ]);
    const [omission] = compare(changed("omitted"));
    expect(omission?.evidence.join()).toContain("omitted");
  });

  test("tell a refused value from an accepted one, and one refusal from another", () => {
    const refusing = (refusal: string) => ({
      setting: NAME,
      runs: [{ given: "supplied", value: "yes", accepted: false, refusal }],
    });
    const after = (facts: SettingFacts) =>
      compareProbes(refusing("not a flag"), facts, [], [])[1]?.result;
    expect(after(refusing("not a flag"))).toBe("pass");
    expect(after(refusing("another rule"))).toBe("fail");
    expect(
      after({
        setting: NAME,
        runs: [{ given: "supplied", value: "yes", ...on }],
      }),
    ).toBe("fail");
  });

  test("fail when a value that was probed is not probed again, or the setting is gone", () => {
    const fewer = {
      ...CORRECTED,
      runs: CORRECTED.runs.filter(({ value }) => value !== true),
    };
    expect(results(fewer)).toEqual([
      ["omission", "pass"],
      ["explicit", "fail"],
    ]);
    expect(
      compareProbes(ORIGINAL, undefined, [], ["stale-default"]).map(
        ({ result }) => result,
      ),
    ).toEqual(["fail", "fail"]);
  });
});
