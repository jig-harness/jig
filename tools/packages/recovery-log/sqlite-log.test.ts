import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  expectSpawnExit,
  expectSpawnKilled,
} from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  enableLoopStalls,
  type LoopStall,
  observeLoopPass,
} from "../../../packages/hub/src/adapters/loop-stalls.ts";
import {
  digestBytes,
  entryDigest,
} from "../../../packages/hub/src/recovery-log/integrity.ts";
import {
  EMPTY_RECOVERY_CHECKPOINT,
  type RecoveryCheckpoint,
} from "../../../packages/hub/src/recovery-log/port.ts";
import { onNetwork } from "../../../packages/hub/src/recovery-log/sqlite-place.ts";
import {
  createSqliteRecoveryLog,
  openSqliteRecoveryCoordinator,
  openSqliteRecoveryLog,
  RecoveryLogFault,
} from "../../../packages/hub/src/recovery-log/sqlite.ts";
import { openAlone } from "../../../packages/hub/src/storage/alone.ts";
import { initialFence } from "./fixture.ts";
import { entry, evidenceOf, readHead, type Report } from "./sqlite-process.ts";

const program = join(import.meta.dirname, "sqlite-process.ts");
const bun = [process.execPath, "--no-env-file"];
// Set these to repeat the tests that depend on the moment at length.
const rounds = Number(process.env.JIG_LOG_ROUNDS ?? 4);
const longLog = Number(process.env.JIG_LOG_ENTRIES ?? 20_000);

let directory: string;
let path: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "jig-sqlite-log-"));
  path = join(directory, "log.sqlite");
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

const create = () => createSqliteRecoveryLog(path, "hub", ["work"]);

function reports(output: string): Report[] {
  // A kill can cut the last line short.
  const lines = output.split("\n").slice(0, -1);
  return lines.map((line) => JSON.parse(line));
}

const lastAcknowledged = (lines: readonly Report[]) =>
  Math.max(0, ...lines.map(({ acknowledged = 0 }) => acknowledged));

/** Start a process on the log and wait until it has begun to write. */
async function startProcess(command: "append" | "purge") {
  const child = Bun.spawn([...bun, program, command, path], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const stderr = new Response(child.stderr).text();
  const started = Promise.withResolvers<void>();
  const read = async () => {
    let text = "";
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) {
      text += decoder.decode(chunk, { stream: true });
      if (text.includes("acknowledged")) started.resolve();
    }
    started.reject(new Error(`The process wrote nothing: ${await stderr}`));
    return text;
  };
  const stdout = read();
  await started.promise;
  const ended = async () => {
    await child.exited;
    return { stdout: await stdout, stderr: await stderr };
  };
  return {
    signal: (name: NodeJS.Signals) => child.kill(name),
    async kill() {
      child.kill("SIGKILL");
      const output = await ended();
      const exitCode = child.signalCode === "SIGKILL" ? null : child.exitCode;
      expectSpawnKilled({ exitCode, ...output }, "log process");
      return reports(output.stdout);
    },
    async finished() {
      const output = await ended();
      expectSpawnExit(
        { exitCode: child.exitCode, ...output },
        0,
        "log process",
      );
      return reports(output.stdout);
    },
  };
}

/** Run a program of its own on the files. Closing a file in this process would
 * release the locks that SQLite holds on it here. */
function runProgram(...command: string[]) {
  expectSpawnExit(Bun.spawnSync(command, { timeout: 20_000 }), 0, command[0]);
}

function faultOf(open: () => Disposable): string | undefined {
  try {
    open()[Symbol.dispose]();
  } catch (error) {
    if (!(error instanceof RecoveryLogFault)) throw error;
    expect(error.message).toBe(`${error.code}: ${error.path}`);
    return error.code;
  }
  return undefined;
}

/** Both handles refuse a file alike. */
function refusal(file = path) {
  const log = faultOf(() => openSqliteRecoveryLog(file));
  expect(faultOf(() => openSqliteRecoveryCoordinator(file))).toBe(log);
  return log;
}

async function append(count: number) {
  using log = openSqliteRecoveryLog(path);
  let head = await readHead(log);
  for (let i = 0; i < count; i += 1) {
    const appended = await log.append(entry(crypto.randomUUID(), head));
    if (!appended.ok) throw new Error(appended.code);
    head = appended.value;
  }
  return head;
}

test("the log's tables are those of the design", () => {
  const read = (file: string) =>
    readFileSync(join(import.meta.dirname, "../../..", file), "utf8");
  expect(read("packages/hub/src/recovery-log/anchor.sql")).toBe(
    read("design/hub-storage/anchor.sql"),
  );
});

test("the handle of a serving Hub cannot move the fence or change an entry", async () => {
  create();
  await append(1);
  using log = openSqliteRecoveryLog(path);
  for (const operation of ["advanceFence", "readCoordinator", "db"])
    expect(operation in log).toBe(false);
  using db = new Database(path);
  for (const statement of [
    "UPDATE recovery_entry SET op_id='other'",
    "DELETE FROM recovery_entry",
    "UPDATE recovery_payload SET bytes=x'00'",
    "DELETE FROM recovery_payload",
  ])
    expect(() => db.run(statement)).toThrow("append-only");
});

test("the scan of the retained log counts toward the pass that reads it", async () => {
  create();
  await append(3);
  using log = openSqliteRecoveryLog(path);
  const localHead = await readHead(log);
  const stalls: LoopStall[] = [];
  let time = 0;
  {
    using _monitor = enableLoopStalls({
      emit: (stall) => stalls.push(stall),
      limitMs: 0,
      now: () => (time += 1),
    });
    await observeLoopPass("startup.recovery", async () => {
      // A start reaches the scan only after it waited for the coordinator.
      await new Promise(setImmediate);
      stalls.length = 0;
      await log.readTail({ ...initialFence, partition: "work", localHead });
    });
  }
  expect(stalls).toEqual([
    {
      name: "startup.recovery",
      milliseconds: expect.any(Number),
      rows: 3,
      bytes: expect.any(Number),
    },
  ]);
  expect(stalls[0]?.bytes).toBeGreaterThan(0);
});

test("a refused entry leaves neither its payload nor its evidence", async () => {
  create();
  using log = openSqliteRecoveryLog(path);
  const first = entry("first", EMPTY_RECOVERY_CHECKPOINT);
  const appended = await log.append(first);
  if (!appended.ok) throw new Error(appended.code);
  const refused = {
    ...entry("second", appended.value),
    opId: "first",
    evidence: evidenceOf("object", new Uint8Array(8)),
  };
  expect(await log.append(refused)).toEqual({
    ok: false,
    code: "duplicate-operation",
  });
  using db = new Database(path, { readonly: true });
  const count = (table: string) =>
    db.query(`SELECT count(*) FROM ${table}`).values()[0]?.[0];
  expect(count("recovery_payload")).toBe(1);
  expect(count("recovery_evidence")).toBe(0);
});

/** Open the log and move its fence, as the next start does. A process that
 * froze inside its transaction keeps the write lock, and one that writes without
 * a pause can hold it for long. Such a start is refused, and tried again. */
async function moveFence(wake: () => void) {
  const deadline = performance.now() + 60_000;
  for (;;) {
    expect(performance.now()).toBeLessThan(deadline);
    try {
      const faults: string[] = [];
      using coordinator = openSqliteRecoveryCoordinator(path, {
        onFault: ({ code }) => faults.push(code),
      });
      const moved = await coordinator.advanceFence(initialFence, "reconcile");
      if (moved.ok) return moved.value;
      expect(faults).toEqual(["log-busy"]);
    } catch (error) {
      expect(error).toMatchObject({ code: "log-busy" });
      wake();
    }
  }
}

// A process that purges moves the write-ahead log most of the time.
test.each([
  ["running", "append"],
  ["frozen", "append"],
  ["running", "purge"],
  ["frozen", "purge"],
] as const)(
  "a %s process that had to %s does nothing after a newer fence",
  async (state, command) => {
    for (let round = 0; round < rounds; round += 1) {
      rmSync(directory, { recursive: true, force: true });
      mkdirSync(directory, { mode: 0o700 });
      create();
      const old = await startProcess(command);
      await Bun.sleep(Math.random() * 20);
      if (state === "frozen") old.signal("SIGSTOP");
      const fence = await moveFence(() => old.signal("SIGCONT"));
      const movedAtMs = performance.timeOrigin + performance.now();
      using log = openSqliteRecoveryLog(path);
      const head = await readHead(log, fence);
      old.signal("SIGCONT");
      const lines = await old.finished();
      expect(await readHead(log, fence)).toEqual(head);
      expect(lastAcknowledged(lines)).toBeLessThanOrEqual(head.seq);
      // The acknowledgement of the last entry can be written a moment later.
      for (const { acknowledged, atMs = 0 } of lines)
        if (atMs > movedAtMs) expect(acknowledged).toBe(head.seq);
      expect(lines.slice(-2)).toEqual([
        { refused: "stale-fence" },
        { signed: false },
      ]);
      const next = entry("next", head, fence);
      expect(await log.append(next)).toMatchObject({ ok: true });
    }
  },
  90_000 + rounds * 5_000,
);

test(
  "a kill at any moment loses nothing acknowledged and the log opens again",
  async () => {
    create();
    let before = 0;
    for (let round = 0; round < rounds * 2; round += 1) {
      const process = await startProcess(round % 2 ? "append" : "purge");
      await Bun.sleep(Math.random() * 60);
      const acknowledged = lastAcknowledged(await process.kill());
      expect(acknowledged).toBeGreaterThan(before);
      using log = openSqliteRecoveryLog(path);
      before = (await readHead(log)).seq;
      expect(before).toBeGreaterThanOrEqual(acknowledged);
      expect(before).toBeLessThanOrEqual(acknowledged + 1);
    }
  },
  30_000 + rounds * 5_000,
);

const note = () => readFileSync(`${path}-note`, "utf8");

test("a kill while the write-ahead log moves into the main file does not refuse the next start", async () => {
  create();
  const deadline = performance.now() + 40_000;
  let inside = 0;
  while (inside < rounds) {
    expect(performance.now()).toBeLessThan(deadline);
    const before = statSync(path, { bigint: true }).ctimeNs;
    const process = await startProcess("purge");
    while (
      !note().startsWith("changing") ||
      statSync(path, { bigint: true }).ctimeNs === before
    )
      expect(performance.now()).toBeLessThan(deadline);
    const acknowledged = lastAcknowledged(await process.kill());
    // The kill hit only if the change was announced and never completed.
    if (note().startsWith("changing")) inside += 1;
    using log = openSqliteRecoveryLog(path);
    expect((await readHead(log)).seq).toBeGreaterThanOrEqual(acknowledged);
  }
}, 60_000);

/** The changes that the main file holds without its write-ahead log. */
function settledChanges() {
  using db = openAlone(path);
  return Number(db.query("SELECT changes FROM log_home").values()[0]?.[0]);
}

test("a copy is refused also after a kill inside that move", async () => {
  create();
  await append(2);
  const older = join(directory, "older");
  copyFileSync(path, older);
  {
    // A run that only records its stop adds no entry.
    using log = openSqliteRecoveryLog(path);
    expect(await log.recordRun(initialFence, 2)).toMatchObject({ ok: true });
  }
  const same = join(directory, "same");
  copyFileSync(path, same);
  writeFileSync(`${path}-note`, `changing ${settledChanges()}\n`);
  expect(refusal()).toBeUndefined();
  // This file holds less than the log held when the move began, also with the
  // write-ahead log beside it, which has the newest count.
  copyFileSync(older, path);
  expect(refusal()).toBe("log-replaced");
  rmSync(`${path}-wal`);
  expect(refusal()).toBe("log-replaced");
  // This one holds as much, and is another file.
  renameSync(same, path);
  expect(refusal()).toBe("log-replaced");
});

test("a copy from before the last move holds fewer changes than the main file", async () => {
  create();
  const before = settledChanges();
  using log = openSqliteRecoveryLog(path);
  const first = entry("first", EMPTY_RECOVERY_CHECKPOINT);
  expect(await log.append(first)).toMatchObject({ ok: true });
  expect(settledChanges()).toBeGreaterThan(before);
});

test("a kill while the log is created leaves none or a complete one", async () => {
  for (let round = 0; round < rounds * 2; round += 1) {
    const child = Bun.spawn([...bun, program, "create", path]);
    while (readdirSync(directory).length === 0 && child.exitCode === null)
      await Bun.sleep(0);
    await Bun.sleep(Math.random() * 15);
    child.kill("SIGKILL");
    await child.exited;
    if (!existsSync(path)) create();
    await append(1);
    rmSync(directory, { recursive: true, force: true });
    mkdirSync(directory, { mode: 0o700 });
  }
}, 60_000);

test("a kill before the new log has its note leaves a log that opens", async () => {
  create();
  rmSync(`${path}-note`);
  await append(1);
  // Once it was used, only the note tells it from a copy.
  rmSync(`${path}-note`);
  expect(refusal()).toBe("log-replaced");
});

test("of several creations at once one wins, and the others leave it alone", async () => {
  for (let round = 0; round < rounds * 2; round += 1) {
    const creators = Array.from({ length: 4 }, () =>
      Bun.spawn([...bun, program, "create", path], { stderr: "pipe" }),
    );
    const codes = await Promise.all(creators.map(({ exited }) => exited));
    expect(codes.sort()).toEqual([0, 1, 1, 1]);
    expect(note()).toStartWith("changed ");
    const drafts = readdirSync(directory).filter((name) => /draft/.test(name));
    expect(drafts).toEqual([]);
    await append(1);
    rmSync(directory, { recursive: true, force: true });
    mkdirSync(directory, { mode: 0o700 });
  }
}, 60_000);

test("only a file that is the log, where it was created, is opened", async () => {
  expect(refusal()).toBe("log-missing");
  writeFileSync(path, "no database\n".repeat(100), { mode: 0o600 });
  expect(refusal()).toBe("log-invalid");
  expect(create).toThrow(`log-exists: ${path}`);
  writeFileSync(path, "");
  expect(refusal()).toBe("log-invalid");
  {
    using other = new Database(path);
    other.run("CREATE TABLE another_program(a)");
  }
  expect(refusal()).toBe("log-invalid");
  rmSync(path);

  create();
  await append(3);
  expect(refusal()).toBeUndefined();
  {
    // Without the write-ahead log an entry is synced under other rules.
    using other = new Database(path);
    other.run("PRAGMA journal_mode=DELETE");
  }
  expect(refusal()).toBe("log-invalid");
  chmodSync(path, 0o640);
  expect(refusal()).toBe("log-insecure");
});

test("a directory in which others can replace the log's files is refused", () => {
  chmodSync(directory, 0o770);
  expect(create).toThrow(`log-insecure: ${directory}`);
  chmodSync(directory, 0o700);
  create();
  chmodSync(directory, 0o702);
  expect(refusal()).toBe("log-insecure");
  // Others may look into it.
  chmodSync(directory, 0o755);
  expect(refusal()).toBeUndefined();
});

// Linux shows the first process's environment as a private file of its owner.
const ofAnotherOwner = "/proc/1/environ";
test.skipIf(process.getuid?.() === 0 || !existsSync(ofAnotherOwner))(
  "a log of another owner is refused",
  () => {
    expect(statSync(ofAnotherOwner).mode & 0o077).toBe(0);
    expect(refusal(ofAnotherOwner)).toBe("log-insecure");
  },
);

test("a network file system is refused by its number", () => {
  expect([0x6969, 0xff534d42, -11317950, 0x65735546].map(onNetwork)).toEqual([
    true,
    true,
    true,
    true,
  ]);
  // ext4, XFS, Btrfs and tmpfs.
  expect([0xef53, 0x58465342, 0x9123683e, 0x01021994].map(onNetwork)).toEqual([
    false,
    false,
    false,
    false,
  ]);
});

test("a moved or copied log is refused where it is now", async () => {
  create();
  await append(3);
  const elsewhere = join(directory, "elsewhere");
  mkdirSync(elsewhere, { mode: 0o700 });
  const copy = join(elsewhere, "log.sqlite");
  for (const suffix of ["", "-note"])
    copyFileSync(path + suffix, copy + suffix);
  expect(refusal(copy)).toBe("log-moved");
  expect(refusal()).toBeUndefined();
  renameSync(path, copy);
  renameSync(`${path}-note`, `${copy}-note`);
  expect(refusal(copy)).toBe("log-moved");
  expect(refusal()).toBe("log-missing");
});

test.each([
  ["an older copy renamed over it", false, ["mv"]],
  ["an older copy written over it", false, ["cp"]],
  ["its own last state written over it", true, ["cp", "--preserve=all"]],
])("a log is refused after %s", async (_how, last, command) => {
  create();
  await append(2);
  const copy = join(directory, "copy");
  if (!last) copyFileSync(path, copy);
  await append(2);
  if (last) copyFileSync(path, copy);
  copyFileSync(`${path}-note`, `${copy}-note`);
  for (const suffix of ["-note", ""])
    runProgram(...command, copy + suffix, path + suffix);
  expect(refusal()).toBe("log-replaced");
});

test("a lost log is never created again beside what it left", async () => {
  create();
  const old = await startProcess("append");
  await old.kill();
  rmSync(path);
  expect(refusal()).toBe("log-missing");
  expect(existsSync(`${path}-wal`)).toBe(true);
  for (const left of [`${path}-wal`, `${path}-note`]) {
    expect(create).toThrow(`log-leftovers: ${left}`);
    expect(existsSync(path)).toBe(false);
    rmSync(left);
  }
  create();
});

const replacements: [string, (copy: string) => void, string][] = [
  ["replaced", (copy) => renameSync(copy, path), "log-replaced"],
  ["overwritten", (copy) => runProgram("cp", copy, path), "log-replaced"],
  ["deleted", () => rmSync(path), "log-missing"],
  ["robbed of its recent entries", () => rmSync(`${path}-wal`), "log-replaced"],
];

test.each(
  replacements.flatMap(([how, replace, code]) => [
    [how, "append", replace, code] as const,
    [how, "signature", replace, code] as const,
  ]),
)(
  "a serving Hub whose log was %s stops at its next %s",
  async (_how, next, replace, code) => {
    create();
    await append(2);
    const copy = join(directory, "copy");
    copyFileSync(path, copy);
    const faults: string[] = [];
    using log = openSqliteRecoveryLog(path, {
      onFault: (fault) => faults.push(`${fault.code}: ${fault.path}`),
    });
    const head = await log.append(entry("third", await readHead(log)));
    if (!head.ok) throw new Error(head.code);
    const sign = () => log.withCurrentFence(initialFence, () => "signed");
    expect(await sign()).toEqual({ ok: true, value: "signed" });
    replace(copy);
    const replaced = { ok: false, code: "invalid-anchor-evidence" } as const;
    const write = () => log.append(entry("fourth", head.value));
    expect(await (next === "append" ? write() : sign())).toEqual(replaced);
    expect(faults).toEqual([`${code}: ${path}`]);
    // It stays stopped, whatever lies at the path later.
    const stopped = { ok: false, code: "unavailable" } as const;
    expect(await write()).toEqual(stopped);
    expect(await sign()).toEqual(stopped);
  },
);

test("another process that reads the log disturbs no Hub that serves", async () => {
  create();
  using log = openSqliteRecoveryLog(path);
  let head = await readHead(log);
  for (const opId of ["first", "second"]) {
    const appended = await log.append(entry(opId, head));
    if (!appended.ok) throw new Error(appended.code);
    head = appended.value;
    runProgram(...bun, program, "read", path);
  }
  expect(await log.append(entry("third", head))).toMatchObject({ ok: true });
});

const secret = "stop: wrong customer, see Edith";

function holdsSecret() {
  const found = Bun.spawnSync(["grep", "-rlaF", secret, directory]);
  return found.stdout.toString().split("\n").filter(Boolean);
}

test("a purge leaves the evidence in none of the log's files", async () => {
  create();
  using log = openSqliteRecoveryLog(path);
  const bytes = new TextEncoder().encode(secret.repeat(500));
  let head = EMPTY_RECOVERY_CHECKPOINT;
  const appendSecret = async (objectId: string) => {
    const evidence = evidenceOf(objectId, bytes);
    const appended = await log.append({ ...entry(objectId, head), evidence });
    if (!appended.ok) throw new Error(appended.code);
    head = appended.value;
  };
  const purge = (objectId: string) =>
    log.purgeEvidence(initialFence, { objectId, throughRevision: 1 });
  await appendSecret("first");
  expect(holdsSecret()).not.toEqual([]);
  expect(await purge("first")).toEqual({ ok: true, value: undefined });
  expect(holdsSecret()).toEqual([]);

  // A reader needs the write-ahead log until it ends.
  await appendSecret("second");
  const reader = new Database(path, { readonly: true });
  reader.run("BEGIN");
  reader.query("SELECT * FROM recovery_entry").all();
  expect(await purge("second")).toEqual({ ok: true, value: undefined });
  expect(holdsSecret()).not.toEqual([]);
  reader.run("COMMIT");
  reader.close();
  expect(await log.recordRun(initialFence, null)).toMatchObject({ ok: true });
  expect(holdsSecret()).toEqual([]);
});

test("a reader delays the cleaning after a purge also when a crash left space to use", async () => {
  create();
  await append(1);
  // A process that died while it wrote leaves more than the last commit.
  appendFileSync(`${path}-wal`, new Uint8Array(200_000));
  using reader = new Database(path, { readonly: true });
  reader.run("BEGIN");
  reader.query("SELECT * FROM recovery_entry").all();
  using log = openSqliteRecoveryLog(path);
  const bytes = new TextEncoder().encode(secret.repeat(500));
  const evidence = evidenceOf("object", bytes);
  const appended = await log.append({
    ...entry("second", await readHead(log)),
    evidence,
  });
  expect(appended).toMatchObject({ ok: true });
  const purged = { objectId: "object", throughRevision: 1 };
  expect(await log.purgeEvidence(initialFence, purged)).toMatchObject({
    ok: true,
  });
  expect(holdsSecret()).not.toEqual([]);
  reader.run("COMMIT");
  expect(await log.recordRun(initialFence, null)).toMatchObject({ ok: true });
  expect(holdsSecret()).toEqual([]);
});

/** The main file and its note, which only a fold changes. */
const settled = () =>
  [path, `${path}-note`].map(
    (file) => statSync(file, { bigint: true }).ctimeNs,
  );
const walSize = () => statSync(`${path}-wal`).size;

test("the end of a run leaves a full log to the first write of the next one", async () => {
  create();
  let before: bigint[] = [];
  {
    using log = openSqliteRecoveryLog(path);
    expect(await log.recordRun(initialFence, null)).toMatchObject({ ok: true });
    using reader = new Database(path, { readonly: true });
    reader.run("BEGIN");
    reader.query("SELECT * FROM recovery_entry").all();
    // A fold is due from here on, and the reader keeps it from emptying the log.
    const payload = new Uint8Array(5 * 1024 * 1024).fill(7);
    const large = entry("large", EMPTY_RECOVERY_CHECKPOINT);
    const appended = await log.append({
      ...large,
      payload,
      payloadDigest: digestBytes(payload),
    });
    expect(appended).toMatchObject({ ok: true });
    reader.run("COMMIT");
    before = settled();
    expect(await log.recordRun(initialFence, 3)).toMatchObject({ ok: true });
  }
  expect(settled()).toEqual(before);
  expect(walSize()).toBeGreaterThan(5 * 1024 * 1024);
  using next = openSqliteRecoveryLog(path);
  expect(await next.recordRun(initialFence, null)).toMatchObject({ ok: true });
  expect(settled()).not.toEqual(before);
  expect(walSize()).toBeLessThan(100_000);
  expect((await readHead(next)).seq).toBe(1);
});

test("a run that ends during a fold ends after it, and folds no more", async () => {
  create();
  using log = openSqliteRecoveryLog(path);
  // The first write of a run folds before it answers.
  const appended = log.append(entry("one", EMPTY_RECOVERY_CHECKPOINT));
  const ended = log.recordRun(initialFence, 1);
  expect(await appended).toMatchObject({ ok: true });
  const before = settled();
  expect(await ended).toMatchObject({ ok: true });
  log[Symbol.dispose]();
  expect(settled()).toEqual(before);
  using coordinator = openSqliteRecoveryCoordinator(path);
  expect(await coordinator.readRun("hub")).toMatchObject({
    value: { stoppedCommits: 1 },
  });
});

test.each(["the end of the run", "the close"])(
  "%s still cleans a log that a reader kept from forgetting purged evidence",
  async (when) => {
    create();
    using log = openSqliteRecoveryLog(path);
    const bytes = new TextEncoder().encode(secret.repeat(500));
    const appended = await log.append({
      ...entry("one", EMPTY_RECOVERY_CHECKPOINT),
      evidence: evidenceOf("object", bytes),
    });
    expect(appended).toMatchObject({ ok: true });
    using reader = new Database(path, { readonly: true });
    reader.run("BEGIN");
    reader.query("SELECT * FROM recovery_entry").all();
    const purged = { objectId: "object", throughRevision: 1 };
    expect(await log.purgeEvidence(initialFence, purged)).toMatchObject({
      ok: true,
    });
    expect(holdsSecret()).not.toEqual([]);
    reader.run("COMMIT");
    if (when === "the close") log[Symbol.dispose]();
    else await log.recordRun(initialFence, 1);
    expect(holdsSecret()).toEqual([]);
  },
);

test("a tail that outgrows its limit is refused, and the same log is still verified", async () => {
  create();
  const head = await append(4);
  const { payload } = entry(crypto.randomUUID(), EMPTY_RECOVERY_CHECKPOINT);
  const maxTailBytes = payload.byteLength * 2;
  using log = openSqliteRecoveryLog(path, { maxTailBytes });
  const read = (localHead: RecoveryCheckpoint) =>
    log.readTail({ ...initialFence, partition: "work", localHead });
  expect(await read(EMPTY_RECOVERY_CHECKPOINT)).toEqual({
    ok: false,
    code: "tail-limit-exceeded",
    seq: 3,
  });
  expect(await read(head)).toEqual({ ok: true, value: { head, entries: [] } });
});

const bubblewrap = Bun.which("bwrap");

// A file system in memory returns the same error as a disk that is full.
test.skipIf(!bubblewrap)(
  "a full disk stops the Hub, and every acknowledged entry is there afterwards",
  () => {
    const small = ["--size", "6000000", "--tmpfs", "/mnt"];
    const result = Bun.spawnSync(
      [
        "bwrap",
        "--ro-bind",
        "/",
        "/",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
      ].concat(small, "--", bun, program, "full", "/mnt"),
      { timeout: 60_000 },
    );
    expectSpawnExit(result, 0, "full disk");
    const lines = reports(result.stdout.toString());
    const acknowledged = lastAcknowledged(lines);
    expect(acknowledged).toBeGreaterThan(10);
    expect(lines).toContainEqual({ fault: "log-full" });
    expect(lines).toContainEqual({ refused: "unavailable" });
    // The Hub itself, a start while the disk is full, and one afterwards.
    const signatures = lines.flatMap(({ signed }) => signed ?? []);
    expect(signatures).toEqual([false, false, true]);
    expect(lines.at(-1)?.ready).toBeGreaterThanOrEqual(acknowledged);
  },
  60_000,
);

test(`a log of ${longLog} entries is verified in pages`, async () => {
  create();
  let head = EMPTY_RECOVERY_CHECKPOINT;
  {
    // Another program writes the entries, so the note is renewed below.
    using db = new Database(path);
    db.run("PRAGMA synchronous=OFF");
    db.transaction(() => {
      for (let seq = 1; seq <= longLog; seq += 1) {
        const made = entry(`operation-${seq}`, head);
        const digest = entryDigest({ ...made, seq });
        db.run("INSERT INTO recovery_payload VALUES ('hub',?,?)", [
          made.payloadDigest,
          made.payload,
        ]);
        db.run(
          "INSERT INTO recovery_entry VALUES ('hub','work',?,1,?,?,?,1,?,NULL,?,?)",
          [
            seq,
            head.seq,
            head.digest,
            digest,
            made.opId,
            made.payloadDigest,
            made.decidedTransition,
          ],
        );
        head = { seq, digest };
      }
      db.run("UPDATE anchor_head SET seq=?,digest=?", [head.seq, head.digest]);
    })();
  }
  writeFileSync(`${path}-note`, "changing 0\n");
  using log = openSqliteRecoveryLog(path);
  const read = () =>
    log.readTail({ ...initialFence, partition: "work", localHead: head });
  Bun.gc(true);
  const before = process.memoryUsage().rss;
  const start = performance.now();
  expect(await read()).toEqual({ ok: true, value: { head, entries: [] } });
  const grown = (process.memoryUsage().rss - before) / 2 ** 20;
  if (process.env.JIG_LOG_ENTRIES)
    console.log(
      `${longLog} entries: ${Math.round(performance.now() - start)} ms, ${Math.round(grown)} MiB more`,
    );
  // All entries at once take over 1 KiB each.
  expect(grown).toBeLessThan(120);
}, 120_000);
