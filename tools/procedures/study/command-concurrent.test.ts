/**
 * Study command end-to-end: concurrent run/grade refusal and killed-run packet rejection.
 */
import { describe, expect } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { sweepEndedStages } from "../staging.ts";
import { confinementSuite, TIMEOUT } from "../test-confinement.ts";
import type { Packet } from "./packet.ts";
import {
  gradesFor,
  readStored,
  studyCommandHarness,
} from "./test-command-harness.ts";
import { judging, start } from "./test-study.ts";

const { confinedTest } = await confinementSuite(
  "the study command (concurrent)",
);
const harness = studyCommandHarness();

describe("a sealed study", () => {
  confinedTest(
    "takes no grades and no second run while one adds to its packet, nor grades of what a killed one left behind",
    async () => {
      judging(harness.server, "confirm");
      const { study: id, directory } = await harness.sealed("graded-midway");
      const { respond } = harness.server;
      const asked = harness.server.requests.length;
      const first = start(harness.bed.host, "replay.ts", [
        "run",
        "--study-id",
        id,
      ]);
      harness.server.respond = async (name) => {
        if (harness.server.requests.length === asked + 2) {
          first.stop();
          await first.said;
        }
        return respond(name);
      };
      expect(await first.said).toMatchObject({ exitCode: 1 });
      const grades = join(directory, "..", "graded-midway.json");
      const early = readStored<Packet>(join(directory, "packet.json"));
      writeFileSync(
        grades,
        JSON.stringify(
          gradesFor(early, "confirmed", join(directory, "packet.json")),
        ),
      );
      const grade = () =>
        harness.replay("grade", "--study-id", id, "--verdicts", grades);

      const second = start(harness.bed.host, "replay.ts", [
        "run",
        "--study-id",
        id,
      ]);
      const during: unknown[] = [];
      harness.server.respond = async (name) => {
        if (harness.server.requests.length === asked + 4) {
          during.push(
            await grade(),
            await harness.replay("run", "--study-id", id),
          );
          second.kill();
          await second.said;
          sweepEndedStages();
        }
        return respond(name);
      };
      await second.said;
      harness.server.respond = respond;
      const running = { exitCode: 1, refusal: { code: "running" } };
      expect(during).toMatchObject([running, running]);
      // The pair it completed is in the attempts store alone by now.
      expect(await grade()).toMatchObject({
        exitCode: 1,
        refusal: { code: "other-packet" },
      });
      const { procedures } = await harness.done("run", "--study-id", id);
      expect(procedures.map(({ complete }) => complete)).toEqual([3, 2]);
      expect(harness.server.requests).toHaveLength(asked + 7);
    },
    TIMEOUT,
  );
});
