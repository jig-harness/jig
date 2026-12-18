/**
 * Study command end-to-end: rechecking a case's probes at its correction commit.
 */
import { describe, expect } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { currentMs, isoFromMs } from "../../../plugin/shared/time.ts";
import { findingId } from "../store/identity.ts";
import { confinementSuite, TIMEOUT } from "../test-confinement.ts";
import { REPOSITORY } from "../test-host.ts";
import { readStored, studyCommandHarness } from "./test-command-harness.ts";
import { GRADER, judging, start } from "./test-study.ts";

const { confinedTest } = await confinementSuite("the study command (recheck)");
const harness = studyCommandHarness();

describe("recheck", () => {
  /** The store's record of a correction of the wrong default, and the name the store gives it. */
  async function corrected(): Promise<string> {
    const finding = findingId(
      REPOSITORY,
      "machine-defaults",
      "progress_review.enabled",
      "stale-default",
    );
    const HOUR = 3_600_000;
    const [at, soon, later] = [0, HOUR, 7 * 24 * HOUR].map((ms) =>
      isoFromMs(currentMs() + ms),
    );
    const window = {
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-01-31T00:00:00.000Z",
    };
    const file = join(harness.bed.host.dir, "intervention.json");
    writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        type: "intervention",
        finding,
        intervention: { repository: REPOSITORY, change: "1", at },
        goal: {
          effect: "the reference says what the code does",
          scope: "progress_review.enabled",
          baseline: { value: 1, unit: "wrong entries", window },
          direction: "decrease",
          regressionTolerance: 0,
          comparisonWindow: { from: soon, to: later },
          owner: GRADER,
          dueDate: later,
          reconsider: ["the setting is removed"],
        },
        correctedRevision: harness.bed.heads.right,
        requiredProbes: ["omission", "explicit"],
        reopening: "the entry is wrong again",
      }),
    );
    const said = await start(harness.bed.host, "store/cli.ts", [
      "record",
      "--repository",
      REPOSITORY,
      "--file",
      file,
    ]).said;
    expectSpawnExit(said, 0, "record");
    return (said.out as { id: string }).id;
  }

  confinedTest(
    "runs a case's probes again at its correction, asks nobody, and settles nothing",
    async () => {
      judging(harness.server, "confirm");
      const { heads } = harness.bed;
      const incident = {
        instance: "machine-defaults",
        incidents: [heads.wrong],
        clean: [],
        controls: [],
      };
      const { study: id } = await harness.sealed("rechecked", {
        sample: 1,
        known: [incident],
      });
      const name = `c-${heads.wrong.slice(0, 16)}`;
      const at = (commit: string, ...more: string[]) =>
        harness.replay(
          ...["recheck", "--study-id", id, "--case", name],
          ...["--corrected", commit, ...more],
        );
      expect(await at(heads.right)).toMatchObject({
        exitCode: 1,
        refusal: { code: "no-report" },
      });
      await harness.done("run", "--study-id", id);
      const asked = harness.server.requests.length;

      const probes = (result: string) => [
        {
          setting: "progress_review.enabled",
          probes: [
            { probe: "omission", result },
            { probe: "explicit", result },
          ],
        },
      ];
      const key = await corrected();
      const held = await at(heads.right, "--intervention", key);
      expect(held).toMatchObject({
        exitCode: 0,
        out: {
          ok: true,
          coverage: "complete",
          recorded: true,
          settings: probes("pass"),
        },
      });
      // A later commit that does not touch the setting is looked at all the same.
      expect(await at(heads.unowned)).toMatchObject({
        exitCode: 0,
        out: { recorded: false, settings: probes("pass") },
      });
      expect(await at(heads.wrong)).toMatchObject({
        exitCode: 1,
        out: { settings: probes("cause-found") },
        refusal: { code: "not-corrected" },
      });
      expect(await at(heads.right, "--intervention", "none")).toMatchObject({
        exitCode: 1,
        refusal: { code: "unknown-intervention" },
      });
      expect(harness.server.requests).toHaveLength(asked);

      const store = await start(harness.bed.host, "store/cli.ts", [
        "report",
        "--repository",
        REPOSITORY,
      ]).said;
      const { json } = store.out as { json: string };
      expect(
        readStored<{ interventions: object[] }>(json).interventions,
      ).toMatchObject([
        {
          key,
          verdict: "pending",
          rechecks: [{ source: "historical-replay", effect: "none" }],
        },
      ]);
    },
    TIMEOUT,
  );
});
