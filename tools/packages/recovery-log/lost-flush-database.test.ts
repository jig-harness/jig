// A write error at a flush of the Hub database's write-ahead log, and then a
// power cut during the next start or restore. Split from lost-flush.test.ts so
// shards run recovery-log and database-log flush tests in parallel.
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Cut, Cuts, Outcome } from "./lost-flush-hub.ts";
import {
  onLinux,
  putBack,
  run,
  summary,
  useLostFlushRunner,
} from "./lost-flush-runner.ts";

useLostFlushRunner();

const database = [false, "hub"] as const;

/** What `integrity_check` says of the database that a cut left. */
function integrity({ files }: Cut): unknown {
  const directory = mkdtempSync(join(tmpdir(), "jig-lost-flush-check-"));
  try {
    for (const name of ["hub.sqlite", "hub.sqlite-wal"])
      writeFileSync(
        join(directory, name),
        Buffer.from(files[name] ?? "", "base64"),
      );
    using db = new Database(join(directory, "hub.sqlite"));
    using check = db.prepare("PRAGMA integrity_check(1)");
    return check.values()[0]?.[0];
  } catch (error) {
    return `${error}`;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

for (const [name, command, next] of [
  ["the stop of that Hub or its next start", "cuts", "start"],
  ["the next start after a kill", "cuts-after-kill", "start"],
  ["a restore after a kill", "cuts-of-restore", "restore"],
] as const)
  onLinux(
    `a write error in the database's log and a power cut in ${name} leave a whole database`,
    async () => {
      const directory = mkdtempSync(join(tmpdir(), "jig-lost-flush-"));
      try {
        if (command !== "cuts") await run("killed", directory, database);
        const { cuts, foldedLost } = await run<Cuts>(
          command,
          directory,
          database,
        );
        const partly = cuts.filter((cut) => cut.folding);
        expect(partly.length).toBeGreaterThan(5);
        const damaged = cuts.map(integrity).filter((found) => found !== "ok");
        expect({ damaged, foldedLost }).toEqual({
          damaged: [],
          foldedLost: false,
        });
        const outcomes: (string | number)[] = [];
        // Each start takes a process. The cuts inside a fold differ by a page.
        for (const cut of cuts) {
          if (cut.folding && partly.indexOf(cut) % 6 !== 0) continue;
          putBack(directory, cut);
          outcomes.push(summary(await run(next, directory, database), cut));
        }
        expect(outcomes).toEqual(outcomes.map(() => 0));
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
    120_000,
  );

onLinux(
  "a start whose disk still refuses the database's log changes nothing in the database",
  async () => {
    const directory = mkdtempSync(join(tmpdir(), "jig-lost-flush-"));
    try {
      await run("killed", directory, database);
      const main = () => readFileSync(join(directory, "hub.sqlite"));
      const before = main();
      const refused = await run<Outcome>("start-refused", directory, database);
      expect(refused).toMatchObject({ refused: "recovery-unavailable" });
      expect("message" in refused && refused.message).toContain(
        '"code":"storage-error"',
      );
      expect(main().equals(before)).toBe(true);
      const after = await run<Outcome>("start", directory, database);
      expect(after).toEqual({
        started: { "front:first": 1, "front:second": 1 },
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
  60_000,
);
