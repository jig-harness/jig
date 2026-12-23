import { expect, test, beforeEach, afterEach } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EMPTY_RECOVERY_CHECKPOINT } from "../../../packages/hub/src/recovery-log/port.ts";
import {
  noteChanged,
  sameFileSystem,
} from "../../../packages/hub/src/recovery-log/sqlite-place.ts";
import {
  createSqliteRecoveryCopy,
  createSqliteRecoveryLog,
  openSqliteRecoveryCoordinator,
  openSqliteRecoveryLog,
  rebuildSqliteRecoveryLog,
  RecoveryLogFault,
} from "../../../packages/hub/src/recovery-log/sqlite.ts";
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

test("a purge leaves the evidence in none of the copy's files", async () => {
  const secret = "stop: wrong customer, see Edith";
  {
    using log = openSqliteRecoveryLog(path, { copyPath });
    const appended = await log.append({
      ...entry("first", EMPTY_RECOVERY_CHECKPOINT),
      evidence: evidenceOf(
        "object",
        new TextEncoder().encode(secret.repeat(500)),
      ),
    });
    if (!appended.ok) throw new Error(appended.code);
    expect(
      await log.purgeEvidence(initialFence, {
        objectId: "object",
        throughRevision: 1,
      }),
    ).toMatchObject({ ok: true });
  }
  const found = readdirSync(directory)
    .map((name) => join(directory, name))
    .filter((file) => statSync(file).isFile())
    .filter((file) => readFileSync(file).includes(secret));
  expect(found).toEqual([]);
});
