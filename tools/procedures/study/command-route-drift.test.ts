/**
 * Study command end-to-end: route-drift refusal and separate study sealing on a changed route.
 */
import { describe, expect } from "bun:test";
import { confinementSuite, TIMEOUT } from "../test-confinement.ts";
import { studyCommandHarness } from "./test-command-harness.ts";
import { judging } from "./test-study.ts";

const { confinedTest } = await confinementSuite(
  "the study command (route drift)",
);
const harness = studyCommandHarness();

describe("a sealed study", () => {
  confinedTest(
    "is not run on another route than the sealed one",
    async () => {
      judging(harness.server, "confirm");
      const file = harness.bed.study({ seed: "drifted" });
      const { study: id } = await harness.done("prepare", "--study", file);
      const asked = harness.server.requests.length;
      harness.bed.host.machine((doc) => {
        const [account] = doc.accounts;
        if (account !== undefined)
          account.spend_cap = { daily: "4.00", timezone: "UTC" };
      });
      try {
        expect(await harness.replay("run", "--study-id", id)).toMatchObject({
          exitCode: 1,
          refusal: { code: "route-drift" },
        });
        expect(harness.server.requests).toHaveLength(asked);
        // What it probes is the same on every route.
        expect(await harness.done("verify", "--study-id", id)).toMatchObject({
          manifests: 7,
          different: [],
        });
        // The same file is another study on this route, with attempts of its own.
        const other = await harness.done("prepare", "--study", file);
        expect(other).toMatchObject({ created: true });
        expect(other.study).not.toBe(id);
        const { procedures } = await harness.done(
          "run",
          "--study-id",
          other.study,
        );
        expect(procedures.map(({ complete }) => complete)).toEqual([5, 2]);
        expect(harness.server.requests).toHaveLength(asked + 7);
        await harness.done("report", "--study-id", other.study);
      } finally {
        harness.bed.host.machine();
      }
      const own = await harness.done("run", "--study-id", id);
      expect(own.procedures.map(({ complete }) => complete)).toEqual([5, 2]);
      expect(harness.server.requests).toHaveLength(asked + 14);
    },
    TIMEOUT,
  );
});
