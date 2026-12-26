// A Hub whose recovery log, its copy or its database's log meets a write error at a flush, and its next start.
// At each step of that start it saves what a power cut there would leave. Linux
// reports a failed flush once: the pages it could not write are still read as
// written, and are on no disk until somebody writes them again past the page
// cache: through it, ext4 leaves new blocks marked as never written. The other
// commands are one start of that Hub, in a process of its own like every start.
import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { basename, join } from "node:path";
import type { Cut, Cuts, Outcome } from "./lost-flush-hub.ts";

// An import of `node:fs` would bind its names before they are replaced below.
const fs: typeof import("node:fs") = createRequire(import.meta.url)("node:fs");
const [command, directory = "", copied, broken] = process.argv.slice(2);
/** The file whose flush fails. */
const wal = `${broken}.sqlite-wal`;
const page = 4096;
const { readFileSync, readlinkSync, writeFileSync } = fs;
const at = (name: string) => join(directory, name);
const nameOf = (file: number) =>
  basename(readlinkSync(`/proc/self/fd/${file}`));

let failing = false;
/** The disk still refuses every flush of that file. */
let refusing = false;
/** Its pages that are on no disk, and those written again since but not
 * flushed. */
const lost = new Set<number>();
const again = new Set<number>();
let onDisk = Buffer.alloc(0);
let inMemory = Buffer.alloc(0);

const isDirect = (file: number) => {
  const flags = /^flags:\s*(\d+)$/m.exec(
    readFileSync(`/proc/self/fdinfo/${file}`, "utf8"),
  )?.[1];
  return (Number.parseInt(flags ?? "0", 8) & fs.constants.O_DIRECT) !== 0;
};

const flushed = (file: number) => {
  if (nameOf(file) !== wal) return;
  for (const number of again) lost.delete(number);
  again.clear();
};

// Before the Hub's modules bind these names.
const real = {
  fsync: fs.fsync,
  fsyncSync: fs.fsyncSync,
  readSync: fs.readSync as (...args: unknown[]) => number,
  writeSync: fs.writeSync as (...args: unknown[]) => number,
};
Object.assign(fs, {
  fsync(file: number, done: (error: Error | null) => void) {
    if (failing && nameOf(file) === wal) {
      failing = false;
      done(Object.assign(new Error("EIO"), { code: "EIO" }));
      return;
    }
    step();
    real.fsync(file, (error) => {
      if (!error) flushed(file);
      step();
      done(error);
    });
  },
  fsyncSync(file: number) {
    if (refusing && nameOf(file) === wal)
      throw Object.assign(new Error("EIO"), { code: "EIO" });
    step();
    real.fsyncSync(file);
    flushed(file);
    step();
  },
  /** Past the page cache the disk answers, which never got the lost pages. */
  readSync(file: number, ...rest: [Buffer, number, number, number]) {
    const read = real.readSync(file, ...rest);
    if (lost.size === 0 || nameOf(file) !== wal || !isDirect(file)) return read;
    const [bytes, to, , from] = rest;
    for (const number of lost) {
      const place = number * page - from;
      if (again.has(number) || place < 0 || place >= read) continue;
      const end = to + Math.min(read, place + page);
      bytes.fill(0, to + place, end);
      pageOf(onDisk, number).copy(bytes, to + place, 0, end - to - place);
    }
    return read;
  },
  writeSync(file: number, ...rest: [unknown, number, number, number]) {
    const written = real.writeSync(file, ...rest);
    if (lost.size > 0 && nameOf(file) === wal && isDirect(file)) {
      const from = rest[3];
      for (
        let number = Math.ceil(from / page);
        number * page < from + written;
        number += 1
      )
        again.add(number);
    }
    return written;
  },
});
const stepped = new WeakSet<object>();
for (const method of ["run", "query"] as const) {
  const call = Database.prototype[method] as (...args: unknown[]) => unknown;
  Object.assign(Database.prototype, {
    [method](this: Database, sql: string, ...rest: unknown[]) {
      if (!/^COMMIT$|wal_checkpoint/.test(sql))
        return call.call(this, sql, ...rest);
      if (method === "run") return folding(() => call.call(this, sql, ...rest));
      // A query runs when its answer is read. The connection keeps it.
      const query = call.call(this, sql, ...rest) as Record<
        "all" | "get" | "values",
        () => unknown
      >;
      if (stepped.has(query)) return query;
      stepped.add(query);
      for (const read of ["all", "get", "values"] as const) {
        const answer = query[read].bind(query);
        query[read] = () => folding(answer);
      }
      return query;
    },
  });
}
const close = Database.prototype.close;
Database.prototype.close = function (throwOnError) {
  folding(() => close.call(this, throwOnError));
};

const pageOf = (bytes: Buffer, number: number) =>
  bytes.subarray(number * page, (number + 1) * page);

/** That file as the disk holds it. A page that SQLite wrote since
 * the failed flush holds other bytes, and counts as written. */
function withoutLost(pages: Iterable<number>) {
  const bytes = readFileSync(at(wal));
  for (const number of pages) {
    const now = pageOf(bytes, number);
    if (!now.equals(pageOf(inMemory, number))) continue;
    now.fill(0);
    pageOf(onDisk, number).copy(now);
  }
  return bytes;
}

/** Run what may move the log into the database. The disk takes the pages it
 * writes there one by one. */
function folding<T>(run: () => T): T {
  step();
  const main = at("hub.sqlite");
  const before = cutting ? readFileSync(main) : undefined;
  const cut = before && state();
  const result = run();
  if (before && cut) {
    const after = readFileSync(main);
    const partly = Buffer.concat([
      before,
      Buffer.alloc(Math.max(0, after.length - before.length)),
    ]);
    if (!after.equals(before) && lost.size > 0) foldedLost = true;
    for (let number = 0; number * page < after.length; number += 1) {
      if (pageOf(partly, number).equals(pageOf(after, number))) continue;
      pageOf(after, number).copy(pageOf(partly, number));
      const files = { ...cut.files, "hub.sqlite": partly.toString("base64") };
      cuts.push({ ...cut, files, folding: true });
    }
  }
  step();
  return result;
}

const acknowledged: Record<string, number> = {};
const cuts: Cut[] = [];
let cutting = false;
let foldedLost = false;
let everLost: number[] = [];

/** What a power cut leaves now. */
function state(pages: Iterable<number> = lost, neverWrittenAgain = false): Cut {
  const files: Record<string, string> = {};
  const noted: string[] = [];
  for (const name of fs.readdirSync(directory).sort()) {
    if (!/^(hub|log|copy)\.sqlite(-wal|-run|-note)?$/.test(name)) continue;
    files[name] = readFileSync(at(name)).toString("base64");
    const main = name.replace(/-note$/, "");
    if (main !== name && hub.isNoted(at(main))) noted.push(main);
  }
  return {
    // A clean stop can take the log away.
    files: files[wal]
      ? { ...files, [wal]: withoutLost(pages).toString("base64") }
      : files,
    noted,
    acknowledged: { ...acknowledged },
    neverWrittenAgain,
  };
}

function step() {
  if (!cutting) return;
  const save = (cut: Cut) => {
    if (!cuts.some((known) => Bun.deepEquals(known, cut))) cuts.push(cut);
  };
  save(state());
  if (broken !== "hub") save(state(everLost, true));
}

const { NEW, nextStart, VIEWERS } = await import("./lost-flush-hub.ts");
const logged: unknown[] = [];
const addsCopy = command === "cuts-of-new-copy";
const hub = await nextStart(
  directory,
  copied === "copy" && !addsCopy,
  (input) => logged.push(input),
);

/** Serve until the write error, and note what it took from the disk. */
async function meetWriteError() {
  await hub.provision();
  if (broken === "hub") {
    // The next start folds these, so that the lost commit alone changes some of
    // their pages. What the log still holds would repair the others.
    await using earlier = await hub.start();
    for (let number = 0; number < 80; number += 1)
      await earlier.grant(`front:${(number * 37) % 80}-${"x".repeat(80)}`);
  }
  const first = await hub.start();
  for (const viewer of VIEWERS)
    acknowledged[viewer] = await first.grant(viewer);
  onDisk = readFileSync(at(wal));
  failing = true;
  // So many rows need new pages, which others point to.
  const many = Array.from({ length: 200 }, (_, at) => `sample/work-${at}`);
  await assert.rejects(
    broken === "hub" ? first.grant(NEW, many) : first.grant(VIEWERS[0]),
  );
  assert(!failing, "The write error was not met");
  inMemory = readFileSync(at(wal));
  for (let number = 0; number * page < inMemory.length; number += 1)
    if (!pageOf(onDisk, number).equals(pageOf(inMemory, number)))
      lost.add(number);
  everLost = [...lost];
  return first;
}

/** The copy then misses the changes of this run, and the next start brings it up
 * to date. */
async function serveWithoutCopy() {
  await using alone = await (await nextStart(directory, false)).start();
  acknowledged[VIEWERS[0]] = await alone.grant(VIEWERS[0]);
}

/** Go on after a Hub that met the error in another process and was killed. */
function afterKill() {
  const left = JSON.parse(readFileSync(at("left.json"), "utf8"));
  Object.assign(acknowledged, left.acknowledged);
  onDisk = Buffer.from(left.onDisk, "base64");
  inMemory = readFileSync(at(wal));
  for (const number of left.lost) lost.add(number);
}

async function cutNextStart(reason: "reconcile" | "restore" = "reconcile") {
  cutting = true;
  {
    await using next = await hub.start(reason);
    for (const viewer of VIEWERS)
      acknowledged[viewer] = await next.grant(viewer);
  }
  saveCuts();
}

function saveCuts() {
  cutting = false;
  const result: Cuts = { cuts, foldedLost };
  writeFileSync(at("cuts.json"), JSON.stringify(result));
}

/** Say what this start holds, or why it refused. */
async function report(reason: "reconcile" | "restore") {
  const outcome: Outcome = await hub.start(reason).then(
    async (started) => {
      await using _ = started;
      return {
        started: Object.fromEntries(
          VIEWERS.map((viewer) => [viewer, started.revision(viewer)]),
        ),
      };
    },
    (error: { code?: string; message?: string }) => ({
      refused: `${error.code}`,
      message: `${error.message} ${JSON.stringify(logged)}`,
    }),
  );
  writeFileSync(at("outcome.json"), JSON.stringify(outcome));
}

if (command === "cuts" || command === "cuts-lagging") {
  {
    await using _first = await meetWriteError();
    // The stop of a Hub that paused over its database can fold that as well.
    cutting = broken === "hub";
  }
  if (command === "cuts-lagging") await serveWithoutCopy();
  await cutNextStart();
} else if (command === "cuts-of-rebuild") {
  await (await meetWriteError())[Symbol.asyncDispose]();
  cutting = true;
  await hub.rebuildLog();
  saveCuts();
} else if (addsCopy) {
  await (await meetWriteError())[Symbol.asyncDispose]();
  cutting = true;
  hub.remakeCopy();
  step();
  saveCuts();
} else if (command === "killed") {
  await meetWriteError();
  const left = { acknowledged, onDisk: onDisk.toString("base64") };
  writeFileSync(at("left.json"), JSON.stringify({ ...left, lost: [...lost] }));
  process.kill(process.pid, "SIGKILL");
} else if (command === "cuts-after-kill" || command === "cuts-of-restore") {
  afterKill();
  await cutNextStart(command === "cuts-of-restore" ? "restore" : "reconcile");
} else if (command === "start-refused") {
  refusing = true;
  await report("reconcile");
} else if (command === "remake-copy") {
  hub.remakeCopy();
  await report("reconcile");
} else if (command === "start") await report("reconcile");
else {
  if (command === "rebuild-and-restore") await hub.rebuildLog();
  await report("restore");
}
