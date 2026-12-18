/**
 * Study command end-to-end: interrupted run reporting, resume without re-asking, and stale-packet grading refusal.
 */
import { describe, expect } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { confinementSuite, TIMEOUT } from "../test-confinement.ts";
import type { StudyReport } from "./model.ts";
import type { Packet } from "./packet.ts";
import {
  gradesFor,
  readStored,
  studyCommandHarness,
} from "./test-command-harness.ts";
import { judging, type Prints, start } from "./test-study.ts";

const { confinedTest } = await confinementSuite("the study command (stopped)");
const harness = studyCommandHarness();

describe("a sealed study", () => {
  confinedTest(
    "that is stopped reports what it has, and goes on from there without asking again",
    async () => {
      judging(harness.server, "confirm");
      const { study: id } = await harness.sealed("stopped");
      const { respond } = harness.server;
      const asked = harness.server.requests.length;
      const running = start(harness.bed.host, "replay.ts", [
        "run",
        "--study-id",
        id,
      ]);
      harness.server.respond = async (name) => {
        if (harness.server.requests.length === asked + 2) {
          running.stop();
          // It ends before it has this answer.
          await running.said;
        }
        return respond(name);
      };
      const ran = await running.said;
      harness.server.respond = respond;
      expect(ran).toMatchObject({ exitCode: 1, refusal: { code: "stopped" } });
      expect((ran.out as Prints["run"]).procedures).toMatchObject([
        { instance: "service-tests", complete: 1, ended: false },
        { instance: "machine-defaults", complete: 0, ended: false },
      ]);
      expect(harness.server.requests).toHaveLength(asked + 2);

      const report = await harness.done("report", "--study-id", id);
      for (const { verdict, rule, reasons } of report.verdicts) {
        expect({ verdict, rule }).toEqual({
          verdict: "collect-evidence",
          rule: 1,
        });
        expect(reasons[0]).toContain("before every case was done");
      }
      const [ci] = readStored<StudyReport>(report.json).procedures;
      expect(ci?.charges.held).toBeGreaterThan(0);

      const packet = join(dirname(report.json), "packet.json");
      const files = [packet, join(dirname(report.json), "key.json")] as const;
      const early = files.map((path) => readFileSync(path, "utf8"));

      const on = await harness.done("run", "--study-id", id);
      expect(on.procedures).toMatchObject([
        {
          complete: 4,
          ended: true,
          reasons: [{ code: "cancelled" }],
        },
        { complete: 2, ended: true, reasons: [] },
      ]);
      // Seven cases, each asked about once, the one that was cut short too.
      expect(harness.server.requests).toHaveLength(asked + 7);

      // A packet that an interrupted run left behind is neither graded nor reported on.
      const whole = readStored<Packet>(packet).digest;
      for (const [at, path] of files.entries())
        writeFileSync(path, early[at] ?? "");
      const old = readStored<Packet>(packet);
      expect(old.digest).not.toBe(whole);
      const grades = join(dirname(packet), "..", "graded-early.json");
      writeFileSync(
        grades,
        JSON.stringify(gradesFor(old, "confirmed", packet)),
      );
      const grading = ["--study-id", id, "--verdicts", grades];
      const refused = { exitCode: 1, refusal: { code: "other-packet" } };
      expect(await harness.replay("grade", ...grading)).toMatchObject(refused);
      await harness.done("report", "--study-id", id);
      expect(readStored<Packet>(packet).digest).toBe(whole);
      expect(await harness.replay("grade", ...grading)).toMatchObject(refused);
    },
    TIMEOUT,
  );
});
