/**
 * Study command end-to-end: `prepare` refusals and sealing idempotency / tamper detection.
 */
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { digestOf } from "../canonical.ts";
import { confinementSuite, TIMEOUT } from "../test-confinement.ts";
import type { Sealed } from "./seal.ts";
import { readStored, studyCommandHarness } from "./test-command-harness.ts";
import { type Prints, start, studyBed } from "./test-study.ts";

const { confinedTest } = await confinementSuite("the study command (prepare)");
const harness = studyCommandHarness();

describe("prepare", () => {
  test(
    "without a grants file says everything that is missing, and what it would have run, and writes nothing",
    async () => {
      const bare = await studyBed();
      rmSync(bare.host.sources.grantsFile);
      const before = readdirSync(bare.host.dir, { recursive: true }).length;
      const file = bare.study({
        grader: null,
        criteria: {
          minimum_pairs: 20,
          most_introduced_alarms: 1,
          least_additions: 2,
        },
      });
      const said = await start(bare.host, "replay.ts", [
        "prepare",
        "--study",
        file,
      ]).said;
      expect(said).toMatchObject({ exitCode: 1, refusal: { code: "blocked" } });
      const { procedures, notes, blockers, study } =
        said.out as Prints["prepare"];
      expect(study).toBeNull();
      const lacking = blockers
        .filter(({ kind }) => kind !== "isolation")
        .map(({ kind, instance }) => [kind, instance]);
      expect(lacking.toSorted()).toEqual([
        ["grader", null],
        ["inference", "machine-defaults"],
        ["inference", "service-tests"],
      ]);
      expect(
        procedures.map(({ instance, counts, cases, exclusions }) => [
          instance,
          counts.ordinary,
          cases.length,
          exclusions.length,
        ]),
      ).toEqual([
        ["service-tests", 3, 5, 0],
        ["machine-defaults", 2, 2, 3],
      ]);
      expect(notes).toEqual([
        expect.stringContaining("3 of the 3 ordinary cases of service-tests"),
        expect.stringContaining(
          "2 of the 2 ordinary cases of machine-defaults",
        ),
      ]);
      // The throwaway home of the process is the one thing that is new.
      expect(
        readdirSync(bare.host.dir, { recursive: true }).length - before,
      ).toBe(1);
      bare.host.cleanup();
    },
    TIMEOUT,
  );

  test("of a range that does not enumerate stops, and selects nothing", async () => {
    const range = {
      end: harness.bed.heads.unowned,
      base: harness.bed.base,
      count: 4,
    };
    const said = await harness.replay(
      "prepare",
      "--study",
      harness.bed.study({ range }),
    );
    expect(said).toMatchObject({
      exitCode: 1,
      out: null,
      refusal: { code: "range" },
    });
  });

  test("without its study, and an unknown command, are usage errors", async () => {
    expectSpawnExit(await harness.replay("prepare"), 2);
    expectSpawnExit(await harness.replay("perform"), 2);
    expect(
      await harness.replay("run", "--study-id", "f".repeat(64)),
    ).toMatchObject({
      exitCode: 1,
      refusal: { code: "unknown-study" },
    });
  });
});

describe("a sealed study", () => {
  confinedTest(
    "is the same one when nothing changed, and holds no text of its evidence beside the store",
    async () => {
      const file = harness.bed.study({ seed: "same" });
      const first = await harness.done("prepare", "--study", file);
      const files = harness.privateFiles();
      const second = await harness.done("prepare", "--study", file);
      expect(second).toMatchObject({ study: first.study, created: false });
      expect(harness.privateFiles()).toEqual(files);
      const path = join(first.directory, "sealed.json");
      const seal = readFileSync(path, "utf8");
      expect(seal).not.toContain("whether the review runs");
      // Whoever lowers a threshold after the results has another study.
      writeFileSync(
        path,
        seal.replace('"least_additions": 2', '"least_additions": 0'),
      );
      const damaged = { exitCode: 1, refusal: { code: "damaged" } };
      expect(
        await harness.replay("report", "--study-id", first.study),
      ).toMatchObject(damaged);
      // Nor is it enough to make the store's record agree with the file.
      const { plan, runs } = readStored<Sealed>(path);
      const db = new Database(
        join(dirname(dirname(first.directory)), "state.sqlite"),
      );
      const { body } = db
        .query<{ body: string }, [string]>(
          "SELECT body FROM studies WHERE id = ?",
        )
        .get(first.study) as { body: string };
      const record = JSON.parse(body);
      for (const source of record.sources)
        if (source.name === "seal") source.revision = digestOf({ plan, runs });
      db.run("UPDATE studies SET body = ? WHERE id = ?", [
        JSON.stringify(record),
        first.study,
      ]);
      db.close();
      expect(
        await harness.replay("report", "--study-id", first.study),
      ).toMatchObject(damaged);
    },
    TIMEOUT,
  );
});
