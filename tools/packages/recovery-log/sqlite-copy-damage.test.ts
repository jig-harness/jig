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
  renameSync,
  rmSync,
  writeFileSync,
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
  PoorerCopy,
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
  "a copy with %s in the %s entry that is ahead of the log is never made again from it without a word",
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
    expectLossNamed(says, "log");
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

test("neither of two sound files that went different ways is made again from the other without a word", async () => {
  await partWays();
  const { fault, says } = refusalOf(() =>
    openSqliteRecoveryLog(path, { copyPath }),
  );
  expect(fault).toMatchObject({ code: "log-replaced", path: copyPath });
  expectLossNamed(says, "copy");
  // Without that log, all that is left is in the copy.
  removeLog();
  expect(await rebuildSqliteRecoveryLog(path, copyPath, "hub")).toMatchObject({
    ok: true,
  });
});

test("a damaged copy that went another way, with as many changes, is never made again from the log without a word", async () => {
  await partWays();
  damageRow(copyPath, unseenDamage[2][1], "first");
  const { fault, says } = refusalOf(() =>
    openSqliteRecoveryLog(path, { copyPath }),
  );
  expect(fault).not.toBeInstanceOf(UnusableCopy);
  expectLossNamed(says, "log");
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
  "a damaged copy that alone names %s is never made again from the log without a word",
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
    expectLossNamed(says, "log");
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
  "a damaged copy is never made again from a log that lost %s without a word",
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
    expectLossNamed(says, "log");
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

/** Change a file as damage does, past every trigger and foreign key. */
function harm(file: string, ...changes: readonly string[]) {
  {
    using db = new Database(file);
    db.run("PRAGMA foreign_keys=OFF");
    db.exec(`DROP TRIGGER IF EXISTS recovery_entry_kept;
      DROP TRIGGER IF EXISTS authority_advance_unchanged;
      DROP TRIGGER IF EXISTS authority_advance_kept;`);
    for (const change of changes) {
      db.run(change);
      expect(db.query("SELECT changes()").values()).not.toEqual([[0]]);
    }
    expect(db.query("PRAGMA integrity_check").values()).toEqual([["ok"]]);
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  }
  noteChanged(file);
}

/** A log and a copy that both hold a row of every kind. */
async function fillBoth() {
  await appendWithEvidence("first");
  await appendWithEvidence("second");
  for (const file of [path, copyPath])
    harm(
      file,
      "INSERT INTO purge_marker VALUES ('hub','gone',1,1)",
      "INSERT OR REPLACE INTO recovery_run VALUES ('hub',1,NULL)",
      "INSERT INTO authority_advance VALUES ('hub',2,1,1),('hub',3,1,2)",
    );
}

const rowsOf = (file: string) => {
  using db = new Database(file, { readonly: true });
  return [
    "anchor_head",
    "recovery_entry",
    "recovery_payload",
    "recovery_evidence",
    "purge_marker",
    "recovery_run",
    "authority_advance",
  ].map((table) => db.query(`SELECT * FROM ${table} ORDER BY 1,2,3`).values());
};

const refusalOfBoth = () =>
  refusalOf(() => openSqliteRecoveryLog(path, { copyPath }));

function expectNeither(says: string) {
  expect(says).toContain("neither file can be made again from the other");
  expect(says).toContain("set up a new Hub");
  expect(says).not.toMatch(/rebuild-log|main\.js provision/);
}

/** One file is whole, and the refusal says what the way from it can lose. */
function expectLossNamed(says: string, source: "log" | "copy") {
  const steps =
    source === "copy"
      ? ["main.js rebuild-log", "main.js restore"]
      : ["main.js provision"];
  const other = source === "copy" ? "log" : "copy";
  expect(says).toContain(`but what only the ${other} holds is lost`);
  expect(says).toContain(`Move the ${other} and its -wal`);
  // The whole file may miss more than damage or a cut explains.
  expect(says).toContain(
    source === "copy"
      ? "It is more if the Hub ran without the copy for a time, or if the copy was put back"
      : "It is more if the log lost something itself",
  );
  for (const step of steps) expect(says).toContain(step);
  expect(says).not.toContain("set up a new Hub");
  expect(says).not.toContain(
    source === "copy" ? "main.js provision" : "rebuild-log",
  );
}

test.each([
  ["another format number", (db: Database) => db.run("PRAGMA user_version=9")],
  [
    "a damaged piece of evidence",
    (db: Database) => db.run("UPDATE recovery_evidence SET bytes=X'00'"),
  ],
  [
    "a lost row",
    (db: Database) =>
      db.run("DELETE FROM recovery_evidence WHERE object_id='first'"),
  ],
] as const)(
  "after a cut in an append, a log with %s is made again from the copy, without a new Hub",
  async (_, damage) => {
    await fillBoth();
    const acknowledged = rowsOf(copyPath);
    {
      // The log is on the disk, and the copy had not committed yet.
      using log = openSqliteRecoveryLog(path);
      const next = entry("told to nobody", await readHead(log));
      expect(await log.append(next)).toMatchObject({ ok: true });
    }
    {
      using db = new Database(path);
      damage(db);
      db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    }
    noteChanged(path);
    const { says } = refusalOfBoth();
    expectLossNamed(says, "copy");
    expect(says).toContain("the last change, which the Hub never acknowledged");
    removeLog();
    expect(await rebuildSqliteRecoveryLog(path, copyPath, "hub")).toMatchObject(
      { ok: true },
    );
    openSqliteRecoveryLog(path, { copyPath })[Symbol.dispose]();
    expect(rowsOf(path)).toEqual(acknowledged);
  },
);

test("a log that alone holds what the Hub acknowledged without its copy says that more can be lost", async () => {
  await fillBoth();
  for (const opId of ["without the copy", "and again"]) {
    using log = openSqliteRecoveryLog(path);
    const next = entry(opId, await readHead(log));
    expect(await log.append(next)).toMatchObject({ ok: true });
  }
  {
    using db = new Database(path);
    db.run("PRAGMA user_version=9");
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  }
  noteChanged(path);
  expectLossNamed(refusalOfBoth().says, "copy");
});

test("a copy in which one name was damaged is made again from the whole log, without a new Hub", async () => {
  await fillBoth();
  harm(
    copyPath,
    "UPDATE recovery_evidence SET object_id='firsu' WHERE object_id='first'",
    "UPDATE recovery_evidence SET bytes=X'00' WHERE object_id='second'",
  );
  const before = rowsOf(path);
  expectLossNamed(refusalOfBoth().says, "log");
  for (const suffix of ["", "-wal", "-shm", "-note"])
    rmSync(copyPath + suffix, { force: true });
  createSqliteRecoveryCopy(path, copyPath);
  openSqliteRecoveryLog(path, { copyPath })[Symbol.dispose]();
  expect(rowsOf(path)).toEqual(before);
});

/** Take the one step that a refusal names for the copy, and lose nothing. */
function remakeCopy(says: string) {
  expect(says).toContain(`${copyPath}: `);
  expect(says).toContain("main.js provision");
  expect(says).not.toContain("rebuild-log");
  const before = rowsOf(path);
  for (const suffix of ["", "-wal", "-shm", "-note"])
    rmSync(copyPath + suffix, { force: true });
  createSqliteRecoveryCopy(path, copyPath);
  openSqliteRecoveryLog(path, { copyPath })[Symbol.dispose]();
  expect(rowsOf(path)).toEqual(before);
  expect(rowsOf(copyPath)).toEqual(before);
}

/** What a copy can lose and still look whole by itself. */
const losses = [
  [
    "a piece of evidence",
    "DELETE FROM recovery_evidence WHERE object_id='first'",
  ],
  ["a purge mark", "DELETE FROM purge_marker"],
  [
    "the first of two authority advances",
    "DELETE FROM authority_advance WHERE authority_generation=2",
  ],
  ["the run of the Hub", "DELETE FROM recovery_run"],
] as const;

test.each(losses)(
  "a copy that lost %s is made again from the whole log beside it",
  async (_, loss) => {
    await fillBoth();
    harm(copyPath, loss);
    const { fault, says } = refusalOfBoth();
    expect(fault).toBeInstanceOf(PoorerCopy);
    expect(fault).toMatchObject({ code: "log-replaced", path: copyPath });
    remakeCopy(says);
  },
);

test("a copy that lost a partition with its entries is made again from the whole log beside it", async () => {
  await fillBoth();
  harm(
    copyPath,
    "DELETE FROM recovery_evidence",
    "DELETE FROM recovery_entry",
    "DELETE FROM anchor_head",
  );
  remakeCopy(refusalOfBoth().says);
});

test("a whole copy whose note does not fit is made again from the log, and never becomes one", async () => {
  await fillBoth();
  writeFileSync(`${copyPath}-note`, "changed by another program\n");
  const { fault, says } = refusalOfBoth();
  expect(fault).toMatchObject({ code: "log-replaced", path: copyPath });
  expect(says).toContain("main.js provision");
  expect(says).not.toContain("rebuild-log");
  removeLog();
  expectNeither(await rebuildRefusal("log-replaced"));
  expect(readdirSync(directory).some((name) => name.startsWith("log."))).toBe(
    false,
  );
});

test("a copy whose note does not fit is no source for the older log beside it", async () => {
  await fillBoth();
  const older = readFileSync(path);
  await appendWithEvidence("third");
  removeLog(["-wal", "-shm", "-note"]);
  writeFileSync(path, older);
  noteChanged(path);
  writeFileSync(`${copyPath}-note`, "changed by another program\n");
  expectLossNamed(refusalOfBoth().says, "log");
});

test.each(losses.slice(0, 3))(
  "a copy that is ahead of the log and lost %s becomes the log only with a word about the loss",
  async (_, loss) => {
    await fillBoth();
    const older = readFileSync(path);
    await appendWithEvidence("third");
    removeLog(["-wal", "-shm", "-note"]);
    writeFileSync(path, older);
    noteChanged(path);
    harm(copyPath, loss);
    expectLossNamed(refusalOfBoth().says, "copy");
  },
);

async function rebuildRefusal(code: string) {
  let refused: unknown;
  try {
    await rebuildSqliteRecoveryLog(path, copyPath, "hub");
  } catch (error) {
    refused = error;
  }
  expect(refused).toMatchObject({ code, path: copyPath });
  return Refusal.log(refused as RecoveryLogFault).message;
}

test.each([
  [
    "a piece of evidence of another instance",
    "UPDATE recovery_evidence SET instance_id='other' WHERE object_id='first'",
    true,
  ],
  [
    "a purge mark of another instance",
    "UPDATE purge_marker SET instance_id='other'",
    true,
  ],
  [
    "a run of another instance",
    "UPDATE recovery_run SET instance_id='other'",
    true,
  ],
  [
    "an authority advance of another instance",
    "UPDATE authority_advance SET instance_id='other' WHERE authority_generation=2",
    true,
  ],
  [
    "a payload of another instance that no entry names",
    `INSERT INTO recovery_payload VALUES ('other','${evidenceOf("", new Uint8Array(1)).digest}',X'00')`,
    true,
  ],
  [
    "text for the revision of a purge",
    "UPDATE purge_marker SET through_rev='damaged'",
    false,
  ],
  [
    "text for the time of a purge",
    "UPDATE purge_marker SET recorded_ms='damaged'",
    true,
  ],
  [
    "text for the commits of a run",
    "UPDATE recovery_run SET stopped_commits='damaged'",
    false,
  ],
  [
    "text for the fence of an authority advance",
    "UPDATE authority_advance SET coordinator_fence_token='damaged'",
    false,
  ],
  [
    "text for the number of changes",
    "UPDATE log_home SET changes='damaged'",
    true,
  ],
] as const)("a copy with %s never becomes a log", async (_, change, isHeld) => {
  await fillBoth();
  harm(copyPath, change);
  // What the copy names there cannot be read, so the log may lack it.
  if (!isHeld) expectLossNamed(refusalOfBoth().says, "log");
  const kept = join(directory, "kept");
  renameSync(path, kept);
  removeLog(["-wal", "-shm"]);
  renameSync(`${path}-note`, `${kept}-note`);
  expectNeither(await rebuildRefusal("log-invalid"));
  expect(
    readdirSync(directory).filter((name) => name.startsWith("log.")),
  ).toEqual([]);
  if (!isHeld) return;
  renameSync(kept, path);
  noteChanged(path);
  remakeCopy(refusalOfBoth().says);
});

/** Damage one letter of the copy's own description of its tables. */
function renameTable() {
  {
    using db = new Database(copyPath);
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  }
  const bytes = readFileSync(copyPath);
  const at = bytes.indexOf("(instance_id,p) REFERENCES anchor_head");
  expect(at).toBeGreaterThan(0);
  bytes.write("x", at + "(instance_id,p) REFERENCES anchor_h".length);
  writeFileSync(copyPath, bytes);
  noteChanged(copyPath);
  using db = new Database(copyPath, { readonly: true });
  expect(db.query("PRAGMA integrity_check").values()).toEqual([["ok"]]);
}

test("a copy whose tables name one that is not there never becomes a log, and is made again from a whole one", async () => {
  await fillBoth();
  {
    using log = openSqliteRecoveryLog(path);
    const next = entry("not in the copy", await readHead(log));
    expect(await log.append(next)).toMatchObject({ ok: true });
  }
  renameTable();
  remakeCopy(refusalOfBoth().says);
  renameTable();
  removeLog();
  expectNeither(await rebuildRefusal("log-invalid"));
  expect(readdirSync(directory).some((name) => name.startsWith("log."))).toBe(
    false,
  );
});

test("a copy that no longer says which file it is is made again from the whole log", async () => {
  await fillBoth();
  harm(copyPath, "DELETE FROM log_home");
  const { fault, says } = refusalOfBoth();
  expect(fault).toMatchObject({ code: "log-invalid", path: copyPath });
  remakeCopy(says);
});

test.each([
  ["a number of changes", "UPDATE log_home SET changes=changes+50"],
  [
    "an authority advance",
    "INSERT INTO authority_advance VALUES ('hub',4,1,3)",
  ],
  ["a fence", "UPDATE coordinator SET coordinator_fence_token=9"],
  ["a recovery epoch", "UPDATE coordinator SET recovery_epoch=9"],
])(
  "a damaged copy that alone tells of %s is never made again from the log without a word",
  async (_, change) => {
    await fillBoth();
    harm(copyPath, change);
    damageRow(copyPath, unseenDamage[2][1], "first");
    const { fault, says } = refusalOfBoth();
    expect(fault).not.toBeInstanceOf(UnusableCopy);
    expectLossNamed(says, "log");
  },
);

test("beside a log that does not open, only a copy that holds all it tells of is a source without a word", async () => {
  await fillBoth();
  writeFileSync(`${path}-note`, "changed by another program\n");
  const { fault, says } = refusalOfBoth();
  expect(fault).toMatchObject({ code: "log-replaced", path });
  expect(says).toContain("main.js rebuild-log");
  harm(copyPath, losses[0][1]);
  const poorer = refusalOfBoth();
  expect(poorer.fault).toMatchObject({ code: "log-replaced", path });
  expectLossNamed(poorer.says, "copy");
});

test("what can still be read of a damaged log counts, also behind a table that cannot", async () => {
  await fillBoth();
  harm(copyPath, losses[0][1]);
  {
    using db = new Database(path);
    db.run("DROP TABLE purge_marker");
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  }
  noteChanged(path);
  expectLossNamed(refusalOfBoth().says, "copy");
});

test("beside a log that does not open, a copy that was moved is no source", async () => {
  await fillBoth();
  harm(copyPath, "UPDATE log_home SET path='/elsewhere/copy.sqlite'");
  writeFileSync(`${path}-note`, "changed by another program\n");
  expectNeither(refusalOfBoth().says);
});

test("beside a log that does not open, a copy that another program holds names no step but to try again", async () => {
  await fillBoth();
  writeFileSync(`${path}-note`, "changed by another program\n");
  using other = new Database(copyPath);
  other.run("BEGIN IMMEDIATE");
  const { fault, says } = refusalOfBoth();
  expect(fault).toMatchObject({ code: "log-busy", path: copyPath });
  expect(says).toContain("run this again");
  expect(says).not.toMatch(/rebuild-log|main\.js provision/);
  other.run("ROLLBACK");
  expect(refusalOfBoth().says).toContain("main.js rebuild-log");
});

test("a copy that counts its changes below zero never becomes a log", async () => {
  await fillBoth();
  harm(copyPath, "UPDATE log_home SET changes=-5");
  const before = readFileSync(copyPath);
  removeLog();
  expectNeither(await rebuildRefusal("log-invalid"));
  expect(readdirSync(directory).some((name) => name.startsWith("log."))).toBe(
    false,
  );
  expect(readFileSync(copyPath).equals(before)).toBe(true);
});

test("a file whose format number is damaged still tells of what the other one lacks", async () => {
  await fillBoth();
  const older = readFileSync(path);
  await appendWithEvidence("third");
  removeLog(["-wal", "-shm", "-note"]);
  writeFileSync(path, older);
  noteChanged(path);
  harm(copyPath, "UPDATE log_home SET changes=changes+1");
  using db = new Database(copyPath);
  db.run("PRAGMA user_version=9");
  db.run("PRAGMA wal_checkpoint(TRUNCATE)");
  noteChanged(copyPath);
  expectLossNamed(refusalOfBoth().says, "log");
});

test.each([
  ["cannot be read", "DROP TABLE anchor_head"],
  ["is gone", "DELETE FROM anchor_head"],
  [
    "was set back",
    "UPDATE anchor_head SET seq=1,digest=(SELECT entry_digest FROM recovery_entry WHERE seq=1)",
  ],
])(
  "a log whose head %s still tells by its entries what the copy lacks",
  async (_, change) => {
    await fillBoth();
    for (const file of [path, copyPath])
      harm(file, "DELETE FROM recovery_evidence WHERE object_id='second'");
    harm(
      copyPath,
      "UPDATE anchor_head SET seq=1,digest=(SELECT entry_digest FROM recovery_entry WHERE seq=1)",
      "DELETE FROM recovery_entry WHERE seq=2",
    );
    {
      using db = new Database(path);
      db.run("PRAGMA foreign_keys=OFF");
      db.run(change);
      db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    }
    noteChanged(path);
    expectLossNamed(refusalOfBoth().says, "copy");
  },
);

test("a copy whose index misses an entry never becomes a log", async () => {
  await fillBoth();
  let page = 0;
  {
    using db = new Database(copyPath);
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    const [found] = db
      .query(
        "SELECT rootpage FROM sqlite_schema WHERE name='sqlite_autoindex_recovery_entry_2'",
      )
      .values();
    page = Number(found?.[0]);
  }
  const bytes = readFileSync(copyPath);
  // The last byte of the page's number of cells.
  const at = (page - 1) * bytes.readUInt16BE(16) + 4;
  expect(bytes[at]).toBe(2);
  bytes[at] = 1;
  writeFileSync(copyPath, bytes);
  noteChanged(copyPath);
  removeLog();
  expectNeither(await rebuildRefusal("log-invalid"));
  expect(readdirSync(directory).some((name) => name.startsWith("log."))).toBe(
    false,
  );
});

test("a head that names an entry which neither file holds any more still counts", async () => {
  await fillBoth();
  harm(copyPath, "DELETE FROM recovery_evidence WHERE object_id='second'");
  harm(
    copyPath,
    "UPDATE anchor_head SET seq=1,digest=(SELECT entry_digest FROM recovery_entry WHERE seq=1)",
    "DELETE FROM recovery_entry WHERE seq=2",
  );
  harm(
    path,
    "DELETE FROM recovery_evidence WHERE object_id='second'",
    "DELETE FROM recovery_entry WHERE seq=2",
  );
  expectLossNamed(refusalOfBoth().says, "copy");
});

test("an entry that lost its digest tells of nothing, so the copy is made again", async () => {
  await fillBoth();
  damageRow(
    copyPath,
    `UPDATE recovery_entry SET entry_digest='sha256:${"0".repeat(64)}' WHERE op_id=?`,
    "first",
  );
  remakeCopy(refusalOfBoth().says);
});
