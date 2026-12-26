// Models a fold of the recovery log that is killed, the next run that folds
// again, and a power cut during that. SQLite and the Hub write real files here.
// The model keeps beside them what the disk holds: a page of the main file is
// there once the checkpoint has flushed it, a note once its directory was. It
// prints the cuts after which the log no longer opens with what was acknowledged.
import { Database } from "bun:sqlite";
import { createRequire } from "node:module";
import { basename, dirname, join } from "node:path";
import type { HostedRecoveryLog } from "../../../packages/hub/src/recovery-log/port.ts";

/** What there is beside the log: nothing, its synchronous copy, or the draft's
 * name that a kill left on it. */
export type Beside = "alone" | "copy" | "draft";
export interface Outcome {
  readonly kills: number;
  readonly cuts: number;
  /** How many cuts lost a page that the killed fold had written. */
  readonly lost: number;
  readonly problems: readonly string[];
}

interface Note {
  readonly text: string;
  /** The main file that a `changed` note is about. */
  readonly of: Buffer;
}
interface Stored {
  readonly main: Buffer;
  readonly wal: Buffer;
  readonly note: Note;
}
interface File {
  /** As a process reads it, and as a kill leaves it. */
  readonly seen: Stored;
  readonly disk: Stored;
}
interface Moment {
  readonly files: Readonly<Record<string, File>>;
  readonly acknowledged: number;
  readonly step: string;
}

type Cut = Readonly<Record<string, Stored>>;

const pageSize = 4096;
// An import of `node:fs` would bind its names before they are replaced below.
const fs: typeof import("node:fs") = createRequire(import.meta.url)("node:fs");
const {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} = fs;
const real = {
  openSync: fs.openSync,
  renameSync: fs.renameSync,
  query: Database.prototype.query as (sql: string) => {
    all(): unknown;
    get(): unknown;
  },
  run: Database.prototype.run as (...args: unknown[]) => unknown,
};

const [beside = "alone", root = ""] = process.argv.slice(2);
/** Each file has a directory of its own, as on two disks. */
const names = beside === "copy" ? ["log", "copy"] : ["log"];
const at = (name: string) => join(root, name, `${name}.sqlite`);
const nameOf = (path: string) =>
  names.find((name) => path.startsWith(join(root, name)));

let files: Record<string, File> = {};
let acknowledged = 0;
let moments: Moment[] | undefined;

const read = (path: string) =>
  existsSync(path) ? readFileSync(path) : Buffer.alloc(0);

/** The file as it is now. Only a rename changes its note. */
const seenNow = (name: string, note: Note): Stored => ({
  main: read(at(name)),
  wal: read(`${at(name)}-wal`),
  note,
});

function change(name: string, step: string, to: (file: File) => Partial<File>) {
  const file = files[name];
  if (!moments || !file) return;
  const seen = seenNow(name, file.seen.note);
  files = { ...files, [name]: { ...file, seen, ...to({ ...file, seen }) } };
  moments.push({ files, acknowledged, step: `${step} ${name}` });
}
const walFlushed = ({ seen, disk }: File) => ({
  disk: { ...disk, wal: seen.wal },
});

const paths = new Map<number, string>();
Object.assign(fs, {
  openSync(path: string, ...rest: [never]) {
    const file = real.openSync(path, ...rest);
    paths.set(file, path);
    return file;
  },
  // The model knows what a flush does, so none has to wait for the disk.
  fsyncSync(file: number) {
    const path = paths.get(file) ?? "";
    const name = names.find((one) => path === dirname(at(one)));
    if (name)
      change(name, "directory flushed", ({ seen, disk }) => ({
        disk: { ...disk, note: seen.note },
      }));
  },
  fsync(file: number, done: (error: null) => void) {
    const name = nameOf(paths.get(file) ?? "");
    if (name) change(name, "write-ahead log flushed", walFlushed);
    done(null);
  },
  renameSync(from: string, to: string) {
    real.renameSync(from, to);
    const name = nameOf(to);
    if (!name || !to.endsWith("-note")) return;
    const text = readFileSync(to, "utf8");
    change(name, "note named", ({ seen }) => ({
      seen: { ...seen, note: { text, of: seen.main } },
    }));
  },
});

const pageOf = (bytes: Buffer, page: number) =>
  bytes.subarray(page * pageSize, (page + 1) * pageSize);

/** The pages in which two states of a main file differ. */
function changedPages(from: Buffer, to: Buffer) {
  const pages = Array.from({ length: to.length / pageSize }, (_, page) => page);
  return pages.filter((page) => !pageOf(from, page).equals(pageOf(to, page)));
}

/** A main file to which only these pages were written, `size` bytes of each. */
function withPages(from: Buffer, to: Buffer, pages: number[], size = pageSize) {
  const end = Math.max(-1, ...pages) * pageSize + size;
  const bytes = Buffer.alloc(Math.max(from.length, end));
  from.copy(bytes);
  for (const page of pages)
    pageOf(to, page)
      .subarray(0, size)
      .copy(bytes, page * pageSize);
  return bytes;
}

/** Run a checkpoint. A kill can end it after each page that it writes. */
function checkpoint(path: string, run: () => unknown) {
  const name = nameOf(path);
  if (!moments || !name) return run();
  // It flushes the write-ahead log before it writes a page.
  change(name, "write-ahead log flushed", walFlushed);
  const before = read(path);
  const result = run();
  const after = read(path);
  const file = files[name];
  if (!file) throw new FixtureRequestError(`No model of ${name}`);
  const pages = changedPages(before, after);
  for (let count = 1; count <= pages.length; count += 1) {
    const main = withPages(before, after, pages.slice(0, count));
    const written = { ...file, seen: { ...file.seen, main } };
    moments.push({
      files: { ...files, [name]: written },
      acknowledged,
      step: `page ${count} of ${pages.length} ${name}`,
    });
  }
  change(name, "main file flushed", ({ seen, disk }) => ({
    disk: { ...disk, main: seen.main },
  }));
  return result;
}

const levels = new WeakMap<Database, string>();
Object.assign(Database.prototype, {
  query(this: Database, sql: string) {
    const statement = real.query.call(this, sql);
    if (!sql.includes("wal_checkpoint")) return statement;
    const run = (how: "all" | "get") => () =>
      checkpoint(this.filename, () => statement[how]());
    return { all: run("all"), get: run("get") };
  },
  run(this: Database, sql: string, ...rest: unknown[]) {
    const result = real.run.call(this, sql, ...rest);
    const level = /^PRAGMA synchronous=(\w+)/.exec(sql)?.[1];
    if (level) levels.set(this, level);
    const name = nameOf(this.filename);
    if (sql === "COMMIT" && name)
      change(
        name,
        "committed",
        levels.get(this) === "NORMAL" ? () => ({}) : walFlushed,
      );
    return result;
  },
});

// They bind the names above.
const { createSqliteRecoveryCopy, createSqliteRecoveryLog } = await import(
  "../../../packages/hub/src/recovery-log/sqlite-file.ts"
);
const { openSqliteRecoveryLog, RecoveryLogFault } = await import(
  "../../../packages/hub/src/recovery-log/sqlite.ts"
);
const { stamp } = await import(
  "../../../packages/hub/src/recovery-log/sqlite-place.ts"
);
const { FixtureRequestError } = await import("./fixture.ts");
const { entry, readHead } = await import("./sqlite-process.ts");

const open = () =>
  openSqliteRecoveryLog(
    at("log"),
    beside === "copy" ? { copyPath: at("copy") } : {},
  );

async function append(log: HostedRecoveryLog) {
  const next = entry(crypto.randomUUID(), await readHead(log));
  const added = await log.append(next);
  if (!added.ok) throw new FixtureRequestError(added.code);
  acknowledged = added.value.seq;
}

const draft = () => `${at("log")}-draft-${"0".repeat(8)}`;

/** Put this state into the very files that the log and its copy are. */
function restore(name: string, { main, wal, note }: Stored) {
  const path = at(name);
  writeFileSync(path, main);
  writeFileSync(`${path}-wal`, wal);
  rmSync(`${path}-shm`, { force: true });
  if (beside === "draft" && !existsSync(draft())) linkSync(path, draft());
  // The note names the file's times, which only the file system sets.
  const fits = note.text.startsWith("changed") && note.of.equals(main);
  writeFileSync(`${path}-note`, fits ? `changed ${stamp(path)}\n` : note.text);
}

/** One run from this state on: it opens the log, appends and so folds. */
async function record(from: Moment) {
  for (const name of names) {
    const file = from.files[name];
    if (file) restore(name, file.seen);
  }
  files = { ...from.files };
  acknowledged = from.acknowledged;
  moments = [];
  {
    using log = open();
    await append(log);
    moments.push({ files, acknowledged, step: "acknowledged" });
  }
  const recorded = moments;
  moments = undefined;
  return recorded;
}

/** What the disk can hold of a file after a power cut: of the pages that were
 * not flushed none, all, one, all but one, or half of one. */
function* leftOf({ seen, disk }: File): Generator<Stored> {
  const pages = changedPages(disk.main, seen.main);
  const mains = [
    disk.main,
    withPages(disk.main, seen.main, pages),
    ...pages.flatMap((page) => [
      withPages(disk.main, seen.main, [page]),
      withPages(disk.main, seen.main, [page], pageSize / 2),
      withPages(
        disk.main,
        seen.main,
        pages.filter((other) => other !== page),
      ),
    ]),
  ];
  const wals = disk.wal.equals(seen.wal) ? [disk.wal] : [disk.wal, seen.wal];
  const notes = disk.note === seen.note ? [disk.note] : [disk.note, seen.note];
  for (const main of mains)
    for (const wal of wals) for (const note of notes) yield { main, wal, note };
}

/** Every way the power can fail at this moment. Two disks lose what they lose
 * apart from each other. */
function cutsOf({ files: now }: Moment): Cut[] {
  return Object.entries(now).flatMap(([name, file]) => {
    const others = Object.entries(now).filter(([other]) => other !== name);
    const beside = (state: "disk" | "seen") =>
      Object.fromEntries(others.map(([other, held]) => [other, held[state]]));
    return [...leftOf(file)].flatMap((left) => [
      { ...beside("disk"), [name]: left },
      { ...beside("seen"), [name]: left },
    ]);
  });
}

const keyOf = (stored: Cut) =>
  Object.values(stored)
    .map(({ main, wal, note }) =>
      [main, wal, note.text, note.of].map((part) => Bun.hash(part)).join(),
    )
    .join();

/** How many entries this state opens with, or why it is refused. */
async function openWith(stored: Cut) {
  for (const [name, state] of Object.entries(stored)) restore(name, state);
  try {
    using log = open();
    return (await readHead(log)).seq;
  } catch (error) {
    if (error instanceof RecoveryLogFault)
      return `${error.code} ${basename(error.path)}`;
    throw error;
  }
}

/** Every file of this moment as a process sees it, or as its disk holds it. */
const allAs = (state: "seen" | "disk", moment: Moment): Cut =>
  Object.fromEntries(
    Object.entries(moment.files).map(([name, file]) => [name, file[state]]),
  );

const older = join(root, "older");

/** Make the files, with entries that stand in the write-ahead log only, and
 * keep the log as it was before its last fold. */
async function prepare(): Promise<Moment> {
  for (const name of names) mkdirSync(join(root, name), { mode: 0o700 });
  createSqliteRecoveryLog(at("log"), "hub", ["work"]);
  if (beside === "copy") createSqliteRecoveryCopy(at("log"), at("copy"));
  {
    using log = open();
    await append(log);
  }
  copyFileSync(at("log"), older);
  {
    using log = open();
    await append(log);
    await append(log);
  }
  for (const name of names) {
    const text = readFileSync(`${at(name)}-note`, "utf8");
    const seen = seenNow(name, { text, of: read(at(name)) });
    files[name] = { seen, disk: seen };
  }
  return { files, acknowledged, step: "" };
}

/** The states that a kill leaves during the fold of the next run. The fold
 * begins once the entry before it is on the disk. */
async function killedFolds(before: Moment) {
  const states = new Map<string, Moment>();
  for (const moment of await record(before)) {
    const { log } = moment.files;
    if (!log?.disk.wal.equals(log.seen.wal)) continue;
    const key = `${keyOf(allAs("seen", moment))} ${keyOf(allAs("disk", moment))}`;
    if (!states.has(key)) states.set(key, moment);
  }
  return [...states.values()];
}

const tried = new Set<string>();
const announced = new Map<string, Cut>();
const problems: string[] = [];
let lost = 0;

/** Cut the power at this moment of the run after the kill, in every way that
 * was not tried yet. */
async function cutPower(killed: Moment, moment: Moment) {
  const written = killed.files.log?.seen.main;
  for (const cut of cutsOf(moment)) {
    const key = `${moment.acknowledged} ${keyOf(cut)}`;
    if (tried.has(key)) continue;
    tried.add(key);
    if (written && !cut.log?.main.equals(written)) lost += 1;
    if (cut.log?.note.text.startsWith("changing"))
      announced.set(cut.log.note.text, cut);
    const found = await openWith(cut);
    if (typeof found === "number" && found >= moment.acknowledged) continue;
    problems.push(
      `killed at "${killed.step}", cut at "${moment.step}": ${found}, ${moment.acknowledged} acknowledged`,
    );
  }
}

/** A log from before the killed fold is none that a cut could leave. */
async function putOlderBack() {
  if (announced.size === 0) problems.push("No change was announced");
  for (const [text, cut] of announced) {
    if (!cut.log) continue;
    const log = { ...cut.log, main: read(older), wal: Buffer.alloc(0) };
    const found = await openWith({ ...cut, log });
    if (found !== "log-replaced log.sqlite")
      problems.push(`an older log beside "${text.trim()}": ${found}`);
  }
}

async function main(): Promise<Outcome> {
  const kills = await killedFolds(await prepare());
  for (const killed of kills)
    for (const moment of await record(killed)) await cutPower(killed, moment);
  await putOlderBack();
  return { kills: kills.length, cuts: tried.size, lost, problems };
}

if (import.meta.main) console.log(JSON.stringify(await main()));
