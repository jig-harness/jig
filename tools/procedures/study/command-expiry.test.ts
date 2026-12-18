/**
 * Study command end-to-end: packet removal and run refusal when stored report text expires.
 */
import { describe, expect } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { confinementSuite, TIMEOUT } from "../test-confinement.ts";
import { REPOSITORY } from "../test-host.ts";
import type { StudyReport } from "./model.ts";
import type { Packet } from "./packet.ts";
import { readStored, studyCommandHarness } from "./test-command-harness.ts";
import { judging, start } from "./test-study.ts";

const { confinedTest } = await confinementSuite("the study command (expiry)");
const harness = studyCommandHarness();

describe("a sealed study", () => {
  confinedTest(
    "keeps its grading packet until the store's texts expire",
    async () => {
      judging(harness.server, "confirm");
      const { study: id } = await harness.sealed("expiring");
      const { packet } = await harness.done("run", "--study-id", id);
      const { claim } = readStored<Packet>(packet).observations[0] ?? {
        claim: "",
      };
      expect(claim).not.toBe("");
      const expired = await start(harness.bed.host, "store/cli.ts", [
        "expire",
        "--repository",
        REPOSITORY,
        "--retention-days",
        "0",
      ]).said;
      expectSpawnExit(expired, 0, "expire");
      expect(existsSync(packet)).toBe(false);
      const { json } = await harness.done("report", "--study-id", id);
      expect(existsSync(packet)).toBe(false);
      const { procedures, grading } = readStored<StudyReport>(json);
      expect(grading.state).toBe("no-packet");
      expect(procedures[1]?.groups[0]).toMatchObject({ complete: 2 });
      const held = harness
        .privateFiles()
        .filter((name) => /\.(?:json|md)$/.test(name))
        .map((name) =>
          readFileSync(join(harness.bed.host.dir, "procedures", name), "utf8"),
        );
      expect(held.filter((text) => text.includes(claim))).toEqual([]);
      expect(await harness.replay("run", "--study-id", id)).toMatchObject({
        exitCode: 1,
        refusal: { code: "expired-text" },
      });
    },
    TIMEOUT,
  );

  confinedTest(
    "asks nobody more once the words of its first pairs have expired",
    async () => {
      judging(harness.server, "confirm");
      const { study: id } = await harness.sealed("expired-early");
      const { respond } = harness.server;
      const asked = harness.server.requests.length;
      const running = start(harness.bed.host, "replay.ts", [
        "run",
        "--study-id",
        id,
      ]);
      harness.server.respond = async (name) => {
        if (harness.server.requests.length === asked + 6) {
          running.stop();
          await running.said;
        }
        return respond(name);
      };
      expect(await running.said).toMatchObject({ exitCode: 1 });
      harness.server.respond = respond;
      const expired = await start(harness.bed.host, "store/cli.ts", [
        ...["expire", "--repository", REPOSITORY, "--retention-days", "0"],
      ]).said;
      expectSpawnExit(expired, 0, "expire");
      expect(await harness.replay("run", "--study-id", id)).toMatchObject({
        exitCode: 1,
        refusal: { code: "expired-text" },
      });
      expect(harness.server.requests).toHaveLength(asked + 6);
    },
    TIMEOUT,
  );
});
