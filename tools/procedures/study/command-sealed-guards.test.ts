/**
 * Study command end-to-end: sealed study guards for withdrawn grants and edited study files.
 */
import { describe, expect } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { grantPilot } from "../pilot/test-pilot.ts";
import { confinementSuite, TIMEOUT } from "../test-confinement.ts";
import { studyCommandHarness } from "./test-command-harness.ts";

const { confinedTest } = await confinementSuite(
  "the study command (sealed guards)",
);
const harness = studyCommandHarness();

describe("a sealed study", () => {
  confinedTest(
    "asks nobody once its grant is withdrawn",
    async () => {
      const { study: id } = await harness.sealed("withdrawn");
      const asked = harness.server.requests.length;
      harness.bed.host.grant((doc) => {
        doc.repositories = {};
      });
      try {
        const said = await harness.replay("run", "--study-id", id);
        expect(said).toMatchObject({
          exitCode: 1,
          refusal: { code: "blocked" },
        });
        expect(said.refusal?.reason).toContain("inference: service-tests");
        expect(harness.server.requests).toHaveLength(asked);
      } finally {
        grantPilot(harness.bed.host);
      }
    },
    TIMEOUT,
  );

  confinedTest(
    "is not run once its file says something else",
    async () => {
      const file = harness.bed.study({ seed: "edited" });
      const { study: id } = await harness.done("prepare", "--study", file);
      writeFileSync(
        file,
        readFileSync(file, "utf8").replace("sample: 30", "sample: 2"),
      );
      for (const command of ["run", "verify"])
        expect(await harness.replay(command, "--study-id", id)).toMatchObject({
          exitCode: 1,
          refusal: {
            code: "changed",
            reason: expect.stringContaining("starts a new study"),
          },
        });
    },
    TIMEOUT,
  );
});
