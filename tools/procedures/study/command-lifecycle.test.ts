/**
 * Study command end-to-end: full study lifecycle from prepare through run, verify, erase, grade and report.
 */
import { describe, expect } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { confinementSuite, TIMEOUT } from "../test-confinement.ts";
import type { Grades } from "./grades.ts";
import type { StudyReport } from "./model.ts";
import type { Packet } from "./packet.ts";
import type { Sealed } from "./seal.ts";
import {
  gradesFor,
  readStored,
  studyCommandHarness,
} from "./test-command-harness.ts";
import { judging, type Prints } from "./test-study.ts";

const { confinedTest } = await confinementSuite(
  "the study command (lifecycle)",
);
const harness = studyCommandHarness();

describe("a study", () => {
  confinedTest(
    "goes from its file to its report, and asks nobody twice",
    async () => {
      judging(harness.server, "dismiss");
      const asked = harness.server.requests.length;
      const made = await harness.done(
        "prepare",
        "--study",
        harness.bed.study(),
      );
      const { study: id, directory } = made;
      expect(made).toMatchObject({
        ok: true,
        created: true,
        blockers: [],
        costs: readStored<Sealed>(join(directory, "sealed.json")).runs.map(
          ({ instance, maximum_micros }) => ({ instance, maximum_micros }),
        ),
      });
      expect(made.costs).toHaveLength(2);
      expect(harness.server.requests).toHaveLength(asked);
      const step = <C extends keyof Prints>(name: C, ...more: string[]) =>
        harness.done(name, "--study-id", id, ...more);

      const ran = await step("run");
      const whole = [
        { instance: "service-tests", cases: 5, complete: 5 },
        { instance: "machine-defaults", cases: 2, complete: 2 },
      ].map((one) => ({ ...one, ended: true, unclosed: 0, reasons: [] }));
      expect(ran.procedures).toEqual(whole);
      expect(harness.server.requests).toHaveLength(asked + 7);

      const packet = readFileSync(ran.packet, "utf8");
      const again = await step("run");
      expect(again.procedures).toEqual(whole);
      expect(harness.server.requests).toHaveLength(asked + 7);
      expect(readFileSync(ran.packet, "utf8")).toBe(packet);

      const attempts = harness.attemptsMade();
      expect(await step("verify")).toMatchObject({
        manifests: 7,
        checks: 7,
        different: [],
      });
      expect(harness.attemptsMade()).toBe(attempts);
      expect(harness.server.requests).toHaveLength(asked + 7);

      // Its responses are erased once, and the attempts, the charges and what the store holds stay.
      expect(await step("erase")).toMatchObject({
        erased: 14,
        walTruncated: true,
      });
      expect(await step("erase")).toMatchObject({
        erased: 0,
        walTruncated: true,
      });
      expect(harness.attemptsMade()).toBe(attempts);
      expect(await step("verify")).toMatchObject({
        manifests: 7,
        checks: 7,
        different: [],
      });
      expect(harness.server.requests).toHaveLength(asked + 7);

      const before = await step("report");
      // The ordinary changes to CI gave both reports nothing to say, so no grade is missing there.
      expect(before.verdicts).toMatchObject([
        { instance: "service-tests", verdict: "checks-alone", rule: 3 },
        { instance: "machine-defaults", verdict: "collect-evidence", rule: 1 },
      ]);

      const grades = join(directory, "..", "graded-by-hand.json");
      writeFileSync(
        grades,
        JSON.stringify(
          gradesFor(readStored<Packet>(ran.packet), "refuted", ran.packet),
        ),
      );
      expect(await step("grade", "--verdicts", grades)).toMatchObject({
        created: true,
      });
      expect(await step("grade", "--verdicts", grades)).toMatchObject({
        created: false,
      });
      const graded = readStored<Grades>(grades);
      const [first] = graded.observations;
      if (first !== undefined)
        graded.observations[0] = { ...first, evidence: ["another source"] };
      writeFileSync(grades, JSON.stringify(graded));
      const other = ["--study-id", id, "--verdicts", grades];
      expect(await harness.replay("grade", ...other)).toMatchObject({
        exitCode: 1,
        refusal: { code: "conflict" },
      });
      expect(await harness.replay("run", "--study-id", id)).toMatchObject({
        exitCode: 1,
        refusal: { code: "graded" },
      });

      const after = await step("report");
      // Every finding was wrong and the judge dismissed each, adding nothing.
      expect(after.verdicts).toMatchObject([
        { verdict: "checks-alone", rule: 3, basis: "simulated" },
        { verdict: "checks-alone", rule: 3, basis: "not-applicable" },
      ]);
      const { procedures, grading } = readStored<StudyReport>(after.json);
      expect(grading).toMatchObject({
        state: "graded",
        in_time: true,
        minutes: expect.any(Number),
      });
      const [ci, defaults] = procedures;
      expect(ci?.groups.map((one) => [one.cohort, one.complete])).toEqual([
        ["ordinary", 3],
        ["incident", 1],
        ["control", 1],
      ]);
      expect(defaults?.groups[0]?.effects).toMatchObject({
        gains: 0,
        losses: 0,
        avoided: 1,
        introduced: 0,
      });
      expect(defaults?.charges).toMatchObject({ of_failures: 0, held: 0 });
      expect(defaults?.charges.charged).toBeGreaterThan(0);
      for (const path of [after.json, after.markdown]) {
        const text = readFileSync(path, "utf8");
        for (const { claim } of readStored<Packet>(ran.packet).observations)
          expect(text).not.toContain(claim);
      }
      expect(readFileSync(after.markdown, "utf8")).toContain(
        "None is claimed.",
      );
    },
    TIMEOUT,
  );
});
