// Damage in the synchronous copy of a recovery log that SQLite's own check does
// not see: a start names a step that both files support, and `rebuild-log` never
// makes a log from such a copy.
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Refusal } from "../../../packages/hub/src/program/failure.ts";
import {
  createSqliteRecoveryCopy,
  createSqliteRecoveryLog,
  openSqliteRecoveryLog,
  rebuildSqliteRecoveryLog,
  RecoveryLogFault,
} from "../../../packages/hub/src/recovery-log/sqlite.ts";
import {
  noteChanged,
  UnusableCopy,
} from "../../../packages/hub/src/recovery-log/sqlite-place.ts";
import { EMPTY_RECOVERY_CHECKPOINT } from "../../../packages/hub/src/recovery-log/port.ts";
import { FixtureRequestError } from "./fixture.ts";
import { entry, evidenceOf, readHead } from "./sqlite-process.ts";

let directory: string;
let path: string;
let copyPath: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "jig-damaged-copy-"));
  path = join(directory, "log.sqlite");
  copyPath = join(directory, "copy.sqlite");
  createSqliteRecoveryLog(path, "hub", ["work"]);
  createSqliteRecoveryCopy(path, copyPath);
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

function removeLog(suffixes = ["", "-wal", "-shm", "-note"]) {
  for (const suffix of suffixes) rmSync(path + suffix, { force: true });
}

/** Damage that SQLite's own check does not see. */
const unseenDamage = [
  [
    "an entry that does not follow",
    "UPDATE recovery_entry SET decided_transition='damaged' WHERE op_id=?",
  ],
  [
    "a payload that lost its digest",
    "UPDATE recovery_payload SET bytes=X'00' WHERE digest=(SELECT payload_digest FROM recovery_entry WHERE op_id=?)",
  ],
  [
    "evidence that lost its digest",
    "UPDATE recovery_evidence SET bytes=X'00' WHERE object_id=?",
  ],
  [
    "a number in place of evidence",
    "UPDATE recovery_evidence SET bytes=7 WHERE object_id=?",
  ],
  [
    "text in place of evidence",
    "UPDATE recovery_evidence SET bytes=CAST(bytes AS TEXT) WHERE object_id=?",
  ],
] as const;

/** Change a row of a file whose SQLite structure stays whole. */
function damageRow(file: string, change: string, opId: string) {
  using db = new Database(file);
  db.exec(`DROP TRIGGER recovery_entry_unchanged;
    DROP TRIGGER recovery_payload_unchanged;`);
  db.run(change, [opId]);
  expect(db.query("SELECT changes()").values()).toEqual([[1]]);
  expect(db.query("PRAGMA integrity_check").values()).toEqual([["ok"]]);
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  noteChanged(file);
}

async function appendWithEvidence(opId: string) {
  using log = openSqliteRecoveryLog(path, { copyPath });
  const next = {
    ...entry(opId, await readHead(log)),
    evidence: evidenceOf(opId, new TextEncoder().encode(opId)),
  };
  expect(await log.append(next)).toMatchObject({ ok: true });
}

function refusalOf(open: () => unknown) {
  try {
    open();
  } catch (error) {
    if (!(error instanceof RecoveryLogFault)) throw error;
    return { fault: error, says: Refusal.log(error).message };
  }
  throw new FixtureRequestError("nothing was refused");
}

test.each(unseenDamage)(
  "a copy with %s is named damaged beside a whole log, and never becomes a log",
  async (_, change) => {
    await appendWithEvidence("first");
    await appendWithEvidence("second");
    damageRow(copyPath, change, "first");
    const { fault, says } = refusalOf(() =>
      openSqliteRecoveryLog(path, { copyPath }),
    );
    expect(fault).toBeInstanceOf(UnusableCopy);
    expect(fault).toMatchObject({ code: "log-invalid", path: copyPath });
    expect(says).toContain("main.js provision");
    expect(says).not.toContain("rebuild-log");

    removeLog();
    const before = readFileSync(copyPath);
    let refused: unknown;
    try {
      await rebuildSqliteRecoveryLog(path, copyPath, "hub");
    } catch (error) {
      refused = error;
    }
    expect(refused).toMatchObject({ code: "log-invalid", path: copyPath });
    const words = Refusal.log(refused as RecoveryLogFault).message;
    expect(words).toContain("set up a new Hub");
    expect(words).not.toContain("rebuild-log");
    expect(
      readdirSync(directory).filter((name) => name.startsWith("log.")),
    ).toEqual([]);
    expect(readFileSync(copyPath).equals(before)).toBe(true);
  },
);

test.each(
  unseenDamage.flatMap(([what, change]) =>
    (["first", "second"] as const).map((opId) => [what, opId, change] as const),
  ),
)(
  "a copy with %s in the %s entry that is ahead of the log is never made again from it",
  async (_, opId, change) => {
    await appendWithEvidence("first");
    copyFileSync(path, join(directory, "older"));
    await appendWithEvidence("second");
    // Put back in place, as a snapshot of the disk does.
    removeLog(["-wal", "-shm", "-note"]);
    copyFileSync(join(directory, "older"), path);
    noteChanged(path);
    damageRow(copyPath, change, opId);
    const { fault, says } = refusalOf(() =>
      openSqliteRecoveryLog(path, { copyPath }),
    );
    // What the copy alone holds would be lost without a word.
    expect(fault).not.toBeInstanceOf(UnusableCopy);
    expect(says).toStartWith(
      opId === "first" ? "log-replaced: " : "log-behind-copy: ",
    );
    expect(says).toContain("set up a new Hub");
    expect(says).not.toMatch(/rebuild-log|main\.js provision/);
  },
);

test("with a damaged log and a damaged copy the refusal names neither as a source", async () => {
  await appendWithEvidence("first");
  for (const file of [path, copyPath])
    damageRow(file, unseenDamage[1][1], "first");
  // The two agree, so only the reader of the entries meets this damage.
  openSqliteRecoveryLog(path, { copyPath })[Symbol.dispose]();
  damageRowAgain(copyPath);
  const { says } = refusalOf(() => openSqliteRecoveryLog(path, { copyPath }));
  expect(says).toContain("set up a new Hub");
  expect(says).not.toMatch(/rebuild-log|main\.js provision/);
});

function damageRowAgain(file: string) {
  using db = new Database(file);
  db.run("UPDATE recovery_evidence SET bytes=X'00'");
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  noteChanged(file);
}

/** The log and the copy each took a change that the other one misses. */
async function partWays() {
  await appendWithEvidence("first");
  {
    using log = openSqliteRecoveryLog(path);
    const next = entry("in the log", await readHead(log));
    expect(await log.append(next)).toMatchObject({ ok: true });
  }
  {
    using copy = openSqliteRecoveryLog(copyPath);
    const next = entry("in the copy", await readHead(copy));
    expect(await copy.append(next)).toMatchObject({ ok: true });
  }
}

test("a sound copy that went another way is refused as replaced, and can become a log", async () => {
  await partWays();
  const { fault, says } = refusalOf(() =>
    openSqliteRecoveryLog(path, { copyPath }),
  );
  expect(fault).toMatchObject({ code: "log-replaced", path: copyPath });
  expect(says).toContain("rebuild-log");
  removeLog();
  expect(await rebuildSqliteRecoveryLog(path, copyPath, "hub")).toMatchObject({
    ok: true,
  });
});

test("a damaged copy that went another way, with as many changes, is never made again from the log", async () => {
  await partWays();
  damageRow(copyPath, unseenDamage[2][1], "first");
  const { fault, says } = refusalOf(() =>
    openSqliteRecoveryLog(path, { copyPath }),
  );
  expect(fault).not.toBeInstanceOf(UnusableCopy);
  expect(says).toContain("set up a new Hub");
  expect(says).not.toMatch(/rebuild-log|main\.js provision/);
});

test.each([
  [
    "a partition without entries",
    `INSERT INTO anchor_head VALUES ('hub','other',0,'${EMPTY_RECOVERY_CHECKPOINT.digest}')`,
  ],
  [
    "a run of the Hub",
    "INSERT OR REPLACE INTO recovery_run VALUES ('hub',1000,NULL)",
  ],
])(
  "a damaged copy that alone names %s is never made again from the log",
  async (_, change) => {
    await appendWithEvidence("first");
    {
      using db = new Database(copyPath);
      db.run(change);
    }
    damageRow(copyPath, unseenDamage[2][1], "first");
    const { fault, says } = refusalOf(() =>
      openSqliteRecoveryLog(path, { copyPath }),
    );
    expect(fault).not.toBeInstanceOf(UnusableCopy);
    expect(says).toContain("set up a new Hub");
    expect(says).not.toMatch(/rebuild-log|main\.js provision/);
  },
);

test.each([
  ["evidence without a purge", [], []],
  [
    "evidence whose revision in the copy is text",
    ["UPDATE recovery_evidence SET revision='damaged'"],
    [],
  ],
  [
    "the purge that the copy names by text",
    [
      "INSERT INTO purge_marker VALUES ('hub','first','damaged',1)",
      "DELETE FROM recovery_evidence",
    ],
    ["INSERT INTO purge_marker VALUES ('hub','first',1,1)"],
  ],
] as const)(
  "a damaged copy is never made again from a log that lost %s",
  async (_, inCopy, inLog) => {
    await appendWithEvidence("first");
    for (const [file, changes] of [
      [path, ["DELETE FROM recovery_evidence", ...inLog]],
      [copyPath, inCopy],
    ] as const) {
      using db = new Database(file);
      for (const change of changes) db.run(change);
      db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    }
    noteChanged(path);
    damageRow(copyPath, unseenDamage[1][1], "first");
    const { fault, says } = refusalOf(() =>
      openSqliteRecoveryLog(path, { copyPath }),
    );
    expect(fault).not.toBeInstanceOf(UnusableCopy);
    expect(says).toContain("set up a new Hub");
    expect(says).not.toMatch(/rebuild-log|main\.js provision/);
  },
);

test("a copy with a damaged payload that no entry names never becomes a log", async () => {
  await appendWithEvidence("first");
  {
    using db = new Database(copyPath);
    db.run(
      `INSERT INTO recovery_payload VALUES ('hub','sha256:${"0".repeat(64)}',X'00')`,
    );
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  }
  noteChanged(copyPath);
  removeLog();
  await expect(
    rebuildSqliteRecoveryLog(path, copyPath, "hub"),
  ).rejects.toMatchObject({ code: "log-invalid", path: copyPath });
  expect(
    readdirSync(directory).filter((name) => name.startsWith("log.")),
  ).toEqual([]);
});
