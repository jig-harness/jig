// A write or read of the log fails, and then its clean-up does. The first error
// is the reason that the log gives, and a write leaves both files as it found them.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EMPTY_RECOVERY_CHECKPOINT } from "../../../packages/hub/src/recovery-log/port.ts";
import {
  createSqliteRecoveryCopy,
  createSqliteRecoveryLog,
  openSqliteRecoveryCoordinator,
  openSqliteRecoveryLog,
  type RecoveryLogFault,
} from "../../../packages/hub/src/recovery-log/sqlite.ts";
import { initialFence } from "./fixture.ts";
import { entry, readHead } from "./sqlite-process.ts";

let directory: string;
let path: string;
let copyPath: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "jig-sqlite-clean-up-"));
  path = join(directory, "log.sqlite");
  copyPath = join(directory, "copy.sqlite");
  createSqliteRecoveryLog(path, "hub", ["work"]);
  createSqliteRecoveryCopy(path, copyPath);
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

/** Every `sql` of these connections does this instead, until disposal. */
function replaceRun(
  sql: Readonly<
    Record<string, (run: (sql: string) => unknown, db: Database) => unknown>
  >,
) {
  const { run } = Database.prototype;
  return spyOn(Database.prototype, "run").mockImplementation(function (
    this: Database,
    ...args: Parameters<Database["run"]>
  ) {
    const instead = sql[args[0]];
    if (!instead) return run.apply(this, args);
    return instead((other) => run.call(this, other), this) as never;
  });
}

test.each([
  ["a fence move without a copy", "fence", false],
  ["a fence move beside a copy", "fence", true],
  ["an append without a copy", "append", false],
  ["an append beside a copy", "append", true],
] as const)(
  "%s reports the error that ended it, not the one of its clean-up",
  async (_, write, copied) => {
    const faults: RecoveryLogFault[] = [];
    const options = {
      ...(copied ? { copyPath } : {}),
      onFault: (fault: RecoveryLogFault) => faults.push(fault),
    };
    using coordinator = openSqliteRecoveryCoordinator(path, options);
    using log = openSqliteRecoveryLog(path, options);
    const next = entry("first", await readHead(log));
    const broken = new Error("EIO");
    using _run = replaceRun({
      COMMIT: () => {
        throw broken;
      },
      // Fails inside a transaction, which stays open.
      ROLLBACK: (run) => run("BEGIN"),
    });
    const result =
      write === "fence"
        ? await coordinator.advanceFence(initialFence, "reconcile")
        : await log.append(next);
    expect(result).toEqual({ ok: false, code: "unavailable" });
    expect(faults.map(({ code, cause }) => [code, cause])).toEqual([
      ["log-unavailable", broken],
    ]);
  },
);

test.each([
  ["a log without a copy goes on", false],
  ["a log beside its copy refuses each call", true],
])(
  "after a read whose disk error made SQLite end the transaction, %s, and the disk error is the reason",
  async (_, copied) => {
    const faults: RecoveryLogFault[] = [];
    using log = openSqliteRecoveryLog(path, {
      ...(copied ? { copyPath } : {}),
      onFault: (fault) => faults.push(fault),
    });
    const next = entry("first", await readHead(log));
    const tail = {
      ...initialFence,
      partition: "work",
      localHead: EMPTY_RECOVERY_CHECKPOINT,
    };
    const read = async () => log.readTail(tail);
    const broken = new Error("EIO");
    const refused = { ok: false, code: "unavailable" };
    {
      using _query = spyOn(Database.prototype, "query").mockImplementation(
        function (this: Database) {
          this.run("ROLLBACK");
          throw broken;
        },
      );
      expect(await read()).toEqual(refused as never);
    }
    const later = [await read(), await log.append(next), await read()];
    expect(later.map(({ ok }) => ok)).toEqual(later.map(() => !copied));
    // A write that is refused stops the log, which then gives no more reasons.
    expect(faults.map(({ code, cause }) => [code, cause])).toEqual(
      Array(copied ? 3 : 1).fill(["log-unavailable", broken]),
    );
  },
);

test.each([
  ["a write", false],
  ["a write that failed", true],
])(
  "%s leaves both files unlocked and SQLite flushing each commit again",
  async (_, fails) => {
    using log = openSqliteRecoveryLog(path, { copyPath });
    const next = entry("first", await readHead(log));
    // The fold after a write opens the files once more, so by connection.
    const levels = new Map<Database, string>();
    {
      using _run = replaceRun({
        ...(fails
          ? {
              COMMIT: () => {
                throw new Error("EIO");
              },
            }
          : {}),
        ...Object.fromEntries(
          ["NORMAL", "FULL"].map((level) => [
            `PRAGMA synchronous=${level}`,
            (run: (sql: string) => unknown, db: Database) => {
              levels.set(db, level);
              return run(`PRAGMA synchronous=${level}`);
            },
          ]),
        ),
      });
      expect((await log.append(next)).ok).toBe(!fails);
    }
    const files = new Set([...levels.keys()].map(({ filename }) => filename));
    expect(files).toEqual(new Set([path, copyPath]));
    expect(new Set(levels.values())).toEqual(new Set(["FULL"]));
    for (const file of [path, copyPath]) {
      using other = new Database(file);
      other.run("BEGIN IMMEDIATE");
      other.run("ROLLBACK");
    }
  },
);
