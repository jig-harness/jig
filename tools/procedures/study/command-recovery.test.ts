/**
 * Study command end-to-end: copying ended attempts into the store before verifying checks.
 */
import { Database } from "bun:sqlite";
import { describe, expect } from "bun:test";
import { join } from "node:path";
import { storeSlug } from "../store/location.ts";
import { confinementSuite, TIMEOUT } from "../test-confinement.ts";
import { REPOSITORY } from "../test-host.ts";
import { studyCommandHarness } from "./test-command-harness.ts";
import { judging } from "./test-study.ts";

const { confinedTest } = await confinementSuite("the study command (recovery)");
const harness = studyCommandHarness();

describe("a study", () => {
  confinedTest(
    "copies ended attempts into the store before it verifies their checks",
    async () => {
      judging(harness.server, "confirm");
      const asked = harness.server.requests.length;
      const { study: id } = await harness.sealed("uncopied");
      await harness.done("run", "--study-id", id);
      expect(harness.server.requests).toHaveLength(asked + 7);
      // A process that died after recording its attempts left them outside the findings store.
      const db = new Database(
        join(
          harness.bed.host.dir,
          "procedures",
          storeSlug(REPOSITORY),
          "state.sqlite",
        ),
      );
      try {
        db.run("DELETE FROM settlements WHERE arm = 'check'");
      } finally {
        db.close();
      }
      expect(await harness.done("verify", "--study-id", id)).toMatchObject({
        manifests: 7,
        checks: 7,
        different: [],
      });
      expect(harness.server.requests).toHaveLength(asked + 7);
    },
    TIMEOUT,
  );
});
