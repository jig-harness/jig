import { Database } from "bun:sqlite";
import { expect, test, beforeEach, afterEach, spyOn } from "bun:test";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { EMPTY_RECOVERY_CHECKPOINT } from "../../../packages/hub/src/recovery-log/port.ts";
import { reconcileCopyOnOpen } from "../../../packages/hub/src/recovery-log/sqlite-copy.ts";
import { syncSqliteRecoveryCopy } from "../../../packages/hub/src/recovery-log/sqlite-file.ts";
import {
  noteChanged,
  noteChanging,
  sameFileSystem,
  stamp,
  UnusableCopy,
} from "../../../packages/hub/src/recovery-log/sqlite-place.ts";
import {
  createSqliteRecoveryCopy,
  createSqliteRecoveryLog,
  openSqliteRecoveryCoordinator,
  openSqliteRecoveryLog,
  rebuildSqliteRecoveryLog,
  RecoveryLogFault,
} from "../../../packages/hub/src/recovery-log/sqlite.ts";
import { Refusal } from "../../../packages/hub/src/program/failure.ts";
import { initialFence } from "./fixture.ts";
import { entry, evidenceOf, readHead } from "./sqlite-process.ts";

let directory: string;
let path: string;
let copyPath: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "jig-sqlite-copy-"));
  path = join(directory, "log.sqlite");
  copyPath = join(directory, "copy.sqlite");
  createSqliteRecoveryLog(path, "hub", ["work"]);
  createSqliteRecoveryCopy(path, copyPath);
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const suffixForSave = [""];

/** Save and restore the files of a log as one state. */
function save(name: string, of: string) {
  const at = join(directory, name);
  mkdirSync(at, { mode: 0o700 });
  for (const suffix of suffixForSave)
    if (existsSync(of + suffix))
      copyFileSync(of + suffix, join(at, suffix ? suffix.slice(1) : "main"));
  return at;
}

function restore(name: string, to: string) {
  const at = join(directory, name);
  for (const suffix of ["-wal", "-shm", "-note"])
    rmSync(to + suffix, { force: true });
  for (const suffix of suffixForSave)
    if (existsSync(join(at, suffix ? suffix.slice(1) : "main")))
      copyFileSync(join(at, suffix ? suffix.slice(1) : "main"), to + suffix);
  // A snapshot restores the note that belongs to these files.
  noteChanged(to);
}

const faultOf = (open: () => Disposable) => {
  try {
    open()[Symbol.dispose]();
  } catch (error) {
    if (!(error instanceof RecoveryLogFault)) throw error;
    return error.code;
  }
  throw new Error("the log was not refused");
};

test("an append, a purge and a fence move reach the copy", async () => {
  let head = EMPTY_RECOVERY_CHECKPOINT;
  {
    using log = openSqliteRecoveryLog(path, { copyPath });
    const appended = await log.append({
      ...entry("first", head),
      evidence: evidenceOf("object", new TextEncoder().encode("secret")),
    });
    if (!appended.ok) throw new Error(appended.code);
    head = appended.value;
    expect(
      await log.purgeEvidence(initialFence, {
        objectId: "object",
        throughRevision: 1,
      }),
    ).toMatchObject({ ok: true });
  }
  {
    using copy = openSqliteRecoveryLog(copyPath);
    expect(await readHead(copy)).toEqual(head);
    expect(
      await copy.readEvidence(initialFence, {
        objectId: "object",
        revision: 1,
      }),
    ).toEqual({ ok: true, value: undefined });
  }
  {
    using coordinator = openSqliteRecoveryCoordinator(path, { copyPath });
    const moved = await coordinator.advanceFence(initialFence, "reconcile");
    expect(moved).toEqual({
      ok: true,
      value: { ...initialFence, coordinatorFenceToken: 2 },
    });
  }
  using copied = openSqliteRecoveryCoordinator(copyPath);
  expect(await copied.readCoordinator("hub")).toEqual({
    ok: true,
    value: { ...initialFence, coordinatorFenceToken: 2 },
  });
});

test("a start refuses a log that is behind its copy", async () => {
  {
    using log = openSqliteRecoveryLog(path, { copyPath });
    const appended = await log.append(
      entry("first", EMPTY_RECOVERY_CHECKPOINT),
    );
    if (!appended.ok) throw new Error(appended.code);
  }
  save("log-before", path);
  {
    using log = openSqliteRecoveryLog(path, { copyPath });
    const appended = await log.append(entry("second", await readHead(log)));
    if (!appended.ok) throw new Error(appended.code);
  }
  restore("log-before", path);
  expect(faultOf(() => openSqliteRecoveryLog(path, { copyPath }))).toBe(
    "log-behind-copy",
  );
});

test("a copy that misses the last entry is brought up to date", async () => {
  {
    using log = openSqliteRecoveryLog(path, { copyPath });
    const appended = await log.append(
      entry("first", EMPTY_RECOVERY_CHECKPOINT),
    );
    if (!appended.ok) throw new Error(appended.code);
  }
  save("copy-before", copyPath);
  {
    using log = openSqliteRecoveryLog(path, { copyPath });
    const appended = await log.append(entry("second", await readHead(log)));
    if (!appended.ok) throw new Error(appended.code);
  }
  restore("copy-before", copyPath);
  const head = await (async () => {
    using log = openSqliteRecoveryLog(path, { copyPath });
    return readHead(log);
  })();
  expect(head.seq).toBe(2);
  using copy = openSqliteRecoveryLog(copyPath);
  expect(await readHead(copy)).toEqual(head);
});

test.each([
  "UPDATE recovery_entry SET decided_transition='damaged' WHERE seq=2",
  "UPDATE recovery_payload SET bytes=X'00' WHERE digest=(SELECT payload_digest FROM recovery_entry WHERE seq=2)",
  "DELETE FROM recovery_payload WHERE digest=(SELECT payload_digest FROM recovery_entry WHERE seq=2)",
  "UPDATE anchor_head SET seq=3 WHERE p='work'",
])(
  "a damaged primary suffix leaves the lagging copy intact (%s)",
  async (damage) => {
    {
      using log = openSqliteRecoveryLog(path, { copyPath });
      const first = await log.append(entry("first", EMPTY_RECOVERY_CHECKPOINT));
      if (!first.ok) throw new Error(first.code);
    }
    save("copy-before", copyPath);
    {
      using log = openSqliteRecoveryLog(path, { copyPath });
      const second = await log.append(entry("second", await readHead(log)));
      if (!second.ok) throw new Error(second.code);
    }
    restore("copy-before", copyPath);
    {
      using primary = new Database(path);
      // Simulate damaged storage without passing through the normal write API.
      primary.exec(`DROP TRIGGER recovery_entry_unchanged;
      DROP TRIGGER recovery_payload_unchanged;
      DROP TRIGGER recovery_payload_kept;`);
      primary.run(damage);
    }
    noteChanged(path);
    const bytesBefore = readFileSync(copyPath);
    expect(faultOf(() => openSqliteRecoveryLog(path, { copyPath }))).toBe(
      "log-invalid",
    );
    expect(readFileSync(copyPath)).toEqual(bytesBefore);
    using copy = openSqliteRecoveryLog(copyPath);
    expect((await readHead(copy)).seq).toBe(1);
  },
);

/** Overwrite the page where a table begins, as a cut in the middle of a fold
 * can, and note the file as the Hub's own. */
function damage(file: string, table = "recovery_entry") {
  const bytes = readFileSync(file);
  using db = new Database(file, { readonly: true });
  const page = Number(
    db
      .query("SELECT rootpage FROM sqlite_master WHERE name=?")
      .values(table)[0]?.[0],
  );
  const { length } = bytes.fill(0xff, (page - 1) * 4096, page * 4096);
  expect(length).toBeGreaterThanOrEqual(page * 4096);
  writeFileSync(file, bytes);
  noteChanged(file);
}

test.each([
  ["the copy", ["copy"], "copy"],
  ["the copy's first page", ["copy-head"], "copy"],
  ["a copy cut to nothing", ["copy-empty"], "copy"],
  ["a copy that lost its end", ["copy-short"], "copy"],
  ["a copy of another format", ["copy-foreign"], "copy"],
  ["the log", ["log"], "log"],
  ["both files", ["log", "copy"], "log"],
] as const)(
  "with damage in %s, the refusal names the copy only beside a whole log",
  async (_, broken, named) => {
    for (const opId of ["first", "second"]) {
      using log = openSqliteRecoveryLog(path, { copyPath });
      const next = entry(opId, await readHead(log));
      expect(await log.append(next)).toMatchObject({ ok: true });
    }
    for (const file of broken)
      if (file === "log" || file === "copy")
        damage(file === "log" ? path : copyPath);
      else {
        rmSync(`${copyPath}-wal`, { force: true });
        if (file === "copy-head")
          writeFileSync(copyPath, "damaged".repeat(1000));
        else if (file === "copy-empty") truncateSync(copyPath);
        else if (file === "copy-short")
          truncateSync(copyPath, statSync(copyPath).size - 4096);
        else {
          using other = new Database(copyPath);
          other.run("PRAGMA application_id=1");
          other.run("PRAGMA wal_checkpoint(TRUNCATE)");
        }
        noteChanged(copyPath);
      }
    const files = [path, copyPath].flatMap((file) => [file, `${file}-wal`]);
    const read = (file: string) =>
      existsSync(file) ? readFileSync(file) : Buffer.alloc(0);
    const before = files.map(read);
    let refusal: unknown;
    try {
      openSqliteRecoveryLog(path, { copyPath })[Symbol.dispose]();
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toMatchObject({
      code: "log-invalid",
      path: named === "copy" ? copyPath : path,
    });
    expect(refusal instanceof UnusableCopy).toBe(named === "copy");
    expect(files.map(read)).toEqual(before);
  },
);

test.each([
  ["copy that reads well", "log"],
  ["copy that cannot be opened", "copy"],
])(
  "a log with invalid entries is never called whole beside a damaged %s",
  async (_, named) => {
    const append = async (opId: string) => {
      using log = openSqliteRecoveryLog(path, { copyPath });
      const next = entry(opId, await readHead(log));
      expect(await log.append(next)).toMatchObject({ ok: true });
    };
    await append("first");
    save("copy-before", copyPath);
    await append("second");
    restore("copy-before", copyPath);
    {
      using primary = new Database(path);
      primary.run("UPDATE anchor_head SET seq=3 WHERE p='work'");
    }
    noteChanged(path);
    if (named === "copy") writeFileSync(copyPath, "damaged".repeat(1000));
    else {
      // A page that belongs to nothing. Only SQLite's own check meets it.
      const bytes = readFileSync(copyPath);
      bytes.writeUInt32BE(bytes.readUInt32BE(28) + 1, 28);
      writeFileSync(copyPath, Buffer.concat([bytes, Buffer.alloc(4096)]));
      using copy = new Database(copyPath, { readonly: true });
      const found = copy.query("PRAGMA integrity_check").values()[0]?.[0];
      expect(found).toContain("never used");
    }
    noteChanged(copyPath);
    let refusal: unknown;
    try {
      openSqliteRecoveryLog(path, { copyPath })[Symbol.dispose]();
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toMatchObject({
      code: "log-invalid",
      path: named === "copy" ? copyPath : path,
    });
    expect(refusal).not.toBeInstanceOf(UnusableCopy);
  },
);

test("a log whose evidence lost its digest is never called whole beside a damaged copy", async () => {
  {
    using log = openSqliteRecoveryLog(path, { copyPath });
    const next = {
      ...entry("first", EMPTY_RECOVERY_CHECKPOINT),
      evidence: evidenceOf("object", new TextEncoder().encode("evidence")),
    };
    expect(await log.append(next)).toMatchObject({ ok: true });
  }
  {
    using primary = new Database(path);
    primary.run("UPDATE recovery_evidence SET bytes=X'00'");
    expect(primary.query("SELECT changes()").values()).toEqual([[1]]);
  }
  noteChanged(path);
  writeFileSync(copyPath, "damaged".repeat(1000));
  noteChanged(copyPath);
  let refusal: unknown;
  try {
    openSqliteRecoveryLog(path, { copyPath })[Symbol.dispose]();
  } catch (error) {
    refusal = error;
  }
  expect(refusal).toMatchObject({ code: "log-invalid", path: copyPath });
  expect(refusal).not.toBeInstanceOf(UnusableCopy);
});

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
  throw new Error("nothing was refused");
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

    for (const suffix of ["", "-wal", "-shm", "-note"])
      rmSync(path + suffix, { force: true });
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
    save("log-before", path);
    await appendWithEvidence("second");
    restore("log-before", path);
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

test("a sound copy that went another way is refused as replaced, and can become a log", async () => {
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
  const { fault, says } = refusalOf(() =>
    openSqliteRecoveryLog(path, { copyPath }),
  );
  expect(fault).toMatchObject({ code: "log-replaced", path: copyPath });
  expect(says).toContain("rebuild-log");
  for (const suffix of ["", "-wal", "-shm", "-note"])
    rmSync(path + suffix, { force: true });
  expect(await rebuildSqliteRecoveryLog(path, copyPath, "hub")).toMatchObject({
    ok: true,
  });
});

test("a copy that was put back from an older one is refused as replaced, not as damaged", async () => {
  const older = join(directory, "older.sqlite");
  copyFileSync(copyPath, older);
  {
    using log = openSqliteRecoveryLog(path, { copyPath });
    const next = entry("first", EMPTY_RECOVERY_CHECKPOINT);
    expect(await log.append(next)).toMatchObject({ ok: true });
  }
  for (const suffix of ["-wal", "-shm"]) rmSync(copyPath + suffix);
  copyFileSync(older, copyPath);
  let refusal: unknown;
  try {
    openSqliteRecoveryLog(path, { copyPath })[Symbol.dispose]();
  } catch (error) {
    refusal = error;
  }
  expect(refusal).toMatchObject({ code: "log-replaced", path: copyPath });
  expect(refusal).not.toBeInstanceOf(UnusableCopy);
  expect(readFileSync(copyPath)).toEqual(readFileSync(older));
});

const readChanges = (db: Database) =>
  Number(db.query("SELECT changes FROM log_home").values()[0]?.[0]);

const support = { countChanges: readChanges, settledChanges: () => undefined };

test("payload pages use the instance and digest index range", () => {
  using primary = new Database(path);
  using copy = new Database(copyPath);
  const query = copy.query.bind(copy);
  const plans: string[] = [];
  const watch = spyOn(copy, "query").mockImplementation((sql: string) => {
    if (
      sql.includes("FROM recovery_payload") &&
      sql.includes("ORDER BY digest")
    ) {
      const parameters = Array.from(sql.matchAll(/\?/g), () => "");
      const rows = copy
        .prepare<{ detail: string }, string[]>(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...parameters);
      plans.push(...rows.map(({ detail }) => detail));
    }
    return query(sql);
  });
  try {
    reconcileCopyOnOpen(primary, copy, path, copyPath, support);
  } finally {
    watch.mockRestore();
  }
  expect(plans).toEqual([
    expect.stringMatching(
      /^SEARCH recovery_payload .*\(instance_id=\? AND digest>\?\)$/,
    ),
  ]);
});

test("checking matched payloads leaves both write locks available", () => {
  using primary = new Database(path);
  using copy = new Database(copyPath);
  using primaryWriter = new Database(path);
  using copyWriter = new Database(copyPath);
  const query = copy.query.bind(copy);
  let checked = false;
  const watch = spyOn(copy, "query").mockImplementation((sql: string) => {
    if (
      sql.includes("FROM recovery_payload") &&
      sql.includes("ORDER BY digest")
    ) {
      primaryWriter.run("BEGIN IMMEDIATE");
      copyWriter.run("BEGIN IMMEDIATE");
      copyWriter.run("ROLLBACK");
      primaryWriter.run("ROLLBACK");
      checked = true;
    }
    return query(sql);
  });
  try {
    reconcileCopyOnOpen(primary, copy, path, copyPath, support);
  } finally {
    watch.mockRestore();
  }
  expect(checked).toBe(true);
});

test("a copy that was moved stops the Hub at its next write", async () => {
  const faults: string[] = [];
  using log = openSqliteRecoveryLog(path, {
    copyPath,
    onFault: (fault) => faults.push(`${fault.code}: ${fault.path}`),
  });
  const first = await log.append(entry("first", await readHead(log)));
  if (!first.ok) throw new Error(first.code);
  rmSync(copyPath);
  copyFileSync(path, copyPath);
  expect(await log.append(entry("second", first.value))).toEqual({
    ok: false,
    code: "invalid-anchor-evidence",
  });
  expect(faults).toEqual([`log-replaced: ${copyPath}`]);
  expect(await log.append(entry("third", first.value))).toEqual({
    ok: false,
    code: "unavailable",
  });
});

test("a command rebuilds a lost log from the copy under a new recovery epoch", async () => {
  {
    using log = openSqliteRecoveryLog(path, { copyPath });
    let head = EMPTY_RECOVERY_CHECKPOINT;
    for (const opId of ["first", "second"]) {
      const appended = await log.append(entry(opId, head));
      if (!appended.ok) throw new Error(appended.code);
      head = appended.value;
    }
  }
  for (const suffix of ["", "-wal", "-shm", "-note"])
    rmSync(path + suffix, { force: true });
  expect(existsSync(path)).toBe(false);
  const rebuilt = await rebuildSqliteRecoveryLog(path, copyPath, "hub");
  expect(rebuilt).toEqual({
    ok: true,
    value: {
      instanceId: "hub",
      coordinatorFenceToken: 2,
      recoveryEpoch: 1,
    },
  });
  if (!rebuilt.ok) throw new Error(rebuilt.code);
  {
    using log = openSqliteRecoveryLog(path);
    const tail = await log.readTail({
      ...rebuilt.value,
      partition: "work",
      localHead: EMPTY_RECOVERY_CHECKPOINT,
    });
    if (!tail.ok) throw new Error(tail.code);
    expect(tail.value.head.seq).toBe(2);
    expect(tail.value.entries.map(({ opId }) => opId)).toEqual([
      "first",
      "second",
    ]);
  }
  {
    using copy = openSqliteRecoveryCoordinator(copyPath);
    expect(await copy.readCoordinator("hub")).toEqual({
      ok: true,
      value: rebuilt.value,
    });
  }
});

test("the copy is on the same file system as the log in this directory", () => {
  expect(sameFileSystem(path, copyPath)).toBe(true);
  expect(statSync(path).dev).toBe(statSync(copyPath).dev);
});

const filesHolding = (needle: string) =>
  readdirSync(directory)
    .map((name) => join(directory, name))
    .filter((file) => statSync(file).isFile())
    .filter((file) => readFileSync(file).includes(needle));

test("a purge leaves the evidence in none of the copy's files while open", async () => {
  const secret = "stop: wrong customer, see Edith";
  const bytes = new TextEncoder().encode(secret.repeat(500));
  using log = openSqliteRecoveryLog(path, { copyPath });
  const first = await log.append({
    ...entry("first", EMPTY_RECOVERY_CHECKPOINT),
    evidence: evidenceOf("object", bytes),
  });
  if (!first.ok) throw new Error(first.code);
  expect(filesHolding(secret)).not.toEqual([]);
  expect(
    await log.purgeEvidence(initialFence, {
      objectId: "object",
      throughRevision: 1,
    }),
  ).toMatchObject({ ok: true });
  // Must be erased from both primary and copy WALs while the Hub is still open.
  expect(filesHolding(secret)).toEqual([]);

  // Second write of the run does not fold on append, so the evidence stays in
  // the copy's WAL until purge empties both WALs while the handle is still open.
  const second = await log.append({
    ...entry("second", first.value),
    evidence: evidenceOf("second-object", bytes),
  });
  if (!second.ok) throw new Error(second.code);
  expect(filesHolding(secret)).toContain(`${copyPath}-wal`);
  expect(
    await log.purgeEvidence(initialFence, {
      objectId: "second-object",
      throughRevision: 1,
    }),
  ).toMatchObject({ ok: true });
  expect(filesHolding(secret)).toEqual([]);

  // A read-only reader on the copy delays emptying the copy's WAL until it ends.
  const third = await log.append({
    ...entry("third", second.value),
    evidence: evidenceOf("third-object", bytes),
  });
  if (!third.ok) throw new Error(third.code);
  const copyReader = new Database(copyPath, { readonly: true });
  copyReader.run("BEGIN");
  copyReader.query("SELECT * FROM recovery_entry").all();
  expect(
    await log.purgeEvidence(initialFence, {
      objectId: "third-object",
      throughRevision: 1,
    }),
  ).toMatchObject({ ok: true });
  expect(filesHolding(secret)).toContain(`${copyPath}-wal`);
  copyReader.run("COMMIT");
  copyReader.close();
  expect(await log.recordRun(initialFence, null)).toMatchObject({ ok: true });
  expect(filesHolding(secret)).toEqual([]);
});

test("open refuses a copy that belongs to another instance or has a diverged history", async () => {
  const foreign = join(directory, "foreign.sqlite");
  createSqliteRecoveryLog(foreign, "someone-else", ["work"]);
  expect(
    faultOf(() => openSqliteRecoveryLog(path, { copyPath: foreign })),
  ).toBe("log-replaced");
  expect(() => syncSqliteRecoveryCopy(path, foreign)).toThrow("log-replaced");

  const wrongPartitions = join(directory, "wrong-partitions.sqlite");
  createSqliteRecoveryLog(wrongPartitions, "hub", ["directory", "work"]);
  expect(
    faultOf(() => openSqliteRecoveryLog(path, { copyPath: wrongPartitions })),
  ).toBe("log-replaced");

  // Same instance and change count, different entries.
  const diverged = join(directory, "diverged.sqlite");
  createSqliteRecoveryLog(diverged, "hub", ["work"]);
  {
    using log = openSqliteRecoveryLog(path, { copyPath });
    expect(
      await log.append(entry("primary-first", EMPTY_RECOVERY_CHECKPOINT)),
    ).toMatchObject({ ok: true });
  }
  {
    using other = openSqliteRecoveryLog(diverged);
    expect(
      await other.append(entry("other-first", EMPTY_RECOVERY_CHECKPOINT)),
    ).toMatchObject({ ok: true });
  }
  expect(
    faultOf(() => openSqliteRecoveryLog(path, { copyPath: diverged })),
  ).toBe("log-replaced");

  // Diverged copy with fewer changes must be refused, not overwritten.
  {
    using log = openSqliteRecoveryLog(path, { copyPath });
    expect(
      await log.append(entry("primary-second", await readHead(log))),
    ).toMatchObject({ ok: true });
  }
  expect(
    faultOf(() => openSqliteRecoveryLog(path, { copyPath: diverged })),
  ).toBe("log-replaced");
  {
    using other = openSqliteRecoveryLog(diverged);
    const tail = await other.readTail({
      ...initialFence,
      partition: "work",
      localHead: EMPTY_RECOVERY_CHECKPOINT,
    });
    if (!tail.ok) throw new Error(tail.code);
    expect(tail.value.entries.map(({ opId }) => opId)).toEqual(["other-first"]);
  }

  // Diverged copy with more changes must be refused as log-replaced, not log-behind-copy.
  {
    using other = openSqliteRecoveryLog(diverged);
    let head = await readHead(other);
    for (const opId of ["other-second", "other-third"]) {
      const appended = await other.append(entry(opId, head));
      if (!appended.ok) throw new Error(appended.code);
      head = appended.value;
    }
  }
  expect(
    faultOf(() => openSqliteRecoveryLog(path, { copyPath: diverged })),
  ).toBe("log-replaced");

  // Same instance and change count, different fence.
  const movedFence = join(directory, "moved-fence.sqlite");
  createSqliteRecoveryLog(movedFence, "hub", ["work"]);
  {
    using coordinator = openSqliteRecoveryCoordinator(movedFence);
    expect(
      await coordinator.advanceFence(initialFence, "reconcile"),
    ).toMatchObject({ ok: true });
  }
  const sameCountPrimary = join(directory, "same-count-primary.sqlite");
  createSqliteRecoveryLog(sameCountPrimary, "hub", ["work"]);
  {
    using log = openSqliteRecoveryLog(sameCountPrimary);
    expect(await log.recordRun(initialFence, null)).toMatchObject({ ok: true });
  }
  {
    // Bring movedFence to the same change count (recordRun does 1 write + 1 fold = 2 changes).
    using coordinator = openSqliteRecoveryCoordinator(movedFence);
    expect(
      await coordinator.advanceFence(
        { ...initialFence, coordinatorFenceToken: 2 },
        "reconcile",
      ),
    ).toMatchObject({ ok: true });
  }
  expect(
    faultOf(() =>
      openSqliteRecoveryLog(sameCountPrimary, { copyPath: movedFence }),
    ),
  ).toBe("log-replaced");
});

test("rebuild refuses a wrong instance without publishing a log and stays resumable", async () => {
  for (const suffix of ["", "-wal", "-shm", "-note"])
    rmSync(path + suffix, { force: true });
  expect(
    await rebuildSqliteRecoveryLog(path, copyPath, "someone-else"),
  ).toEqual({
    ok: false,
    code: "unknown-head",
  });
  expect(existsSync(path)).toBe(false);
  // Resuming with the right instance succeeds cleanly.
  const rebuilt = await rebuildSqliteRecoveryLog(path, copyPath, "hub");
  expect(rebuilt).toEqual({
    ok: true,
    value: { instanceId: "hub", coordinatorFenceToken: 2, recoveryEpoch: 1 },
  });

  // If the rebuilt log loses its note (interrupted right after linkSync), open refuses it safely.
  rmSync(`${path}-note`);
  expect(faultOf(() => openSqliteRecoveryLog(path, { copyPath }))).toBe(
    "log-replaced",
  );
  // If a crash happens after publishing the rebuilt log and before syncing the copy,
  // opening the pair brings the lagging copy to the new epoch.
  const copyBeforeRebuild = join(directory, "copy-before-rebuild.sqlite");
  createSqliteRecoveryLog(copyBeforeRebuild, "hub", ["work"]);
  const rebuiltPath = join(directory, "rebuilt-only.sqlite");
  save("copy-epoch-0", copyBeforeRebuild);
  const rebuiltAgain = await rebuildSqliteRecoveryLog(
    rebuiltPath,
    copyBeforeRebuild,
    "hub",
  );
  expect(rebuiltAgain).toMatchObject({ ok: true });
  restore("copy-epoch-0", copyBeforeRebuild);
  {
    using opened = openSqliteRecoveryLog(rebuiltPath, {
      copyPath: copyBeforeRebuild,
    });
    expect(opened).toBeDefined();
  }
  using coordinator = openSqliteRecoveryCoordinator(copyBeforeRebuild);
  expect(await coordinator.readCoordinator("hub")).toEqual(rebuiltAgain);
});

test("bringing a lagging copy up to date erases purged evidence while open", async () => {
  const secret = "stop: wrong customer, see Edith";
  const bytes = new TextEncoder().encode(secret.repeat(500));
  {
    using log = openSqliteRecoveryLog(path, { copyPath });
    const appended = await log.append({
      ...entry("first", EMPTY_RECOVERY_CHECKPOINT),
      evidence: evidenceOf("object", bytes),
    });
    if (!appended.ok) throw new Error(appended.code);
  }
  save("copy-with-secret", copyPath);
  {
    using log = openSqliteRecoveryLog(path, { copyPath });
    expect(
      await log.purgeEvidence(initialFence, {
        objectId: "object",
        throughRevision: 1,
      }),
    ).toMatchObject({ ok: true });
  }
  restore("copy-with-secret", copyPath);
  expect(readFileSync(copyPath).includes(secret)).toBe(true);
  using log = openSqliteRecoveryLog(path, { copyPath });
  expect(log).toBeDefined();
  expect(
    [path, `${path}-wal`, copyPath, `${copyPath}-wal`]
      .filter((file) => existsSync(file))
      .filter((file) => readFileSync(file).includes(secret)),
  ).toEqual([]);
});

test("open does not mistake an in-flight mirrored write for a stale copy", async () => {
  // Holding the primary write lock prevents sync from racing a live writer.
  {
    using _keeper = new Database(path, { readonly: true });
    _keeper.query("SELECT * FROM coordinator").all();
    using holder = new Database(path);
    holder.run("BEGIN IMMEDIATE");
    expect(() => syncSqliteRecoveryCopy(path, copyPath)).toThrow("log-busy");
  }
  // Holding the copy write lock while primary is ahead (the window between
  // primary.COMMIT and copy.COMMIT) must refuse with log-busy instead of
  // reading a stale WAL snapshot and entering sync.
  {
    using primary = openSqliteRecoveryLog(path);
    const appended = await primary.append(
      entry("ahead", EMPTY_RECOVERY_CHECKPOINT),
    );
    if (!appended.ok) throw new Error(appended.code);
  }
  {
    using _primaryKeeper = new Database(path, { readonly: true });
    _primaryKeeper.query("SELECT 1 FROM log_home").all();
    using _copyKeeper = new Database(copyPath, { readonly: true });
    _copyKeeper.query("SELECT 1 FROM log_home").all();
    using copyHolder = new Database(copyPath);
    copyHolder.run("BEGIN IMMEDIATE");
    using primaryDb = new Database(path, { readwrite: true, create: false });
    using copyDb = new Database(copyPath, { readwrite: true, create: false });
    primaryDb.run("PRAGMA busy_timeout=50");
    copyDb.run("PRAGMA busy_timeout=50");
    expect(() =>
      reconcileCopyOnOpen(primaryDb, copyDb, path, copyPath, {
        countChanges: (db) =>
          Number(db.query("SELECT changes FROM log_home").values()[0]?.[0]),
        settledChanges: () => undefined,
      }),
    ).toThrow("log-busy");
  }
  // Once the copy write lock is free, open brings it up to date cleanly.
  // Concurrent openers during live appends never disturb or fault the serving handle.
  const faults: string[] = [];
  using log = openSqliteRecoveryLog(path, {
    copyPath,
    onFault: (fault) => faults.push(`${fault.code}: ${fault.path}`),
  });
  let head = await readHead(log);
  const first = await log.append(entry("first", head));
  if (!first.ok) throw new Error(first.code);
  head = first.value;
  const copyBefore = stamp(copyPath);
  // Opening a matched copy writes nothing to the copy's main file.
  openSqliteRecoveryLog(path, { copyPath })[Symbol.dispose]();
  expect(stamp(copyPath)).toBe(copyBefore);
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
        import { openSqliteRecoveryLog } from ${JSON.stringify(join(import.meta.dir, "../../../packages/hub/src/recovery-log/sqlite.ts"))};
        for (let i = 0; i < 25; i++) {
          using l = openSqliteRecoveryLog(${JSON.stringify(path)}, { copyPath: ${JSON.stringify(copyPath)} });
        }
      `,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  for (let i = 0; i < 25; i += 1) {
    const appended = await log.append(entry(`concurrent-${i}`, head));
    if (!appended.ok) throw new Error(appended.code);
    head = appended.value;
  }
  const exitCode = await child.exited;
  expectSpawnExit(
    {
      exitCode,
      stdout: await new Response(child.stdout).text(),
      stderr: await new Response(child.stderr).text(),
    },
    0,
    "concurrent copy opener",
  );
  expect(faults).toEqual([]);
});

test.each([
  ["a new log", 0],
  ["a copy of a used log", 1],
])(
  "%s stays usable when the draft name that a kill left is deleted later",
  async (_, entries) => {
    const append = async (file: string, count: number) => {
      using log = openSqliteRecoveryLog(file);
      for (let i = 0; i < count; i += 1) {
        const next = entry(crypto.randomUUID(), await readHead(log));
        expect(await log.append(next)).toMatchObject({ ok: true });
      }
    };
    await append(path, entries);
    const made = join(directory, "made.sqlite");
    if (entries === 0) createSqliteRecoveryLog(made, "hub", ["work"]);
    else createSqliteRecoveryCopy(path, made);
    // A kill right after the file got its name: it still has the draft's too.
    const draft = `${made}-draft-${crypto.randomUUID()}`;
    linkSync(made, draft);
    rmSync(`${made}-note`);
    if (entries > 0) noteChanging(made, entries);
    const other = `${made}-draft-other`;
    copyFileSync(path, other);
    await append(made, 1);
    rmSync(draft, { force: true });
    await append(made, 1);
    using log = openSqliteRecoveryLog(made);
    expect((await readHead(log)).seq).toBe(entries + 2);
    expect(existsSync(other)).toBe(true);
  },
);

test("a used log stays usable when its disk is full as the draft's name is taken away", async () => {
  const append = async () => {
    using log = openSqliteRecoveryLog(path);
    const next = entry(crypto.randomUUID(), await readHead(log));
    expect(await log.append(next)).toMatchObject({ ok: true });
    return (await readHead(log)).seq;
  };
  expect(await append()).toBe(1);
  // An earlier release left the draft's name and noted the file with both.
  const draft = `${path}-draft-${crypto.randomUUID()}`;
  linkSync(path, draft);
  noteChanged(path);
  // No note can be written, as on a full disk.
  const next = `${path}-note.next`;
  mkdirSync(next);
  expect(() => openSqliteRecoveryLog(path)).toThrow("log-unavailable");
  rmSync(next, { recursive: true });
  expect(await append()).toBe(2);
  expect(existsSync(draft)).toBe(false);
});
