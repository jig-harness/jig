// A Hub whose recovery log, or its copy, meets a write error at a flush, and its next start.
// At each step of that start it saves what a power cut there would leave. Linux
// reports a failed flush once: the pages it could not write are still read as
// written, and are on no disk until somebody writes them again. The other
// commands are one start of that Hub, in a process of its own like every start.
import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { basename, join } from "node:path";
import type { Cut, Outcome } from "./lost-flush-hub.ts";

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
/** Its pages that are on no disk, and those written again since but not
 * flushed. */
const lost = new Set<number>();
const again = new Set<number>();
let onDisk = Buffer.alloc(0);
let inMemory = Buffer.alloc(0);

const flushed = (file: number) => {
  if (nameOf(file) !== wal) return;
  for (const number of again) lost.delete(number);
  again.clear();
};

// Before the Hub's modules bind these names.
const real = {
  fsync: fs.fsync,
  fsyncSync: fs.fsyncSync,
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
    step();
    real.fsyncSync(file);
    flushed(file);
    step();
  },
  writeSync(file: number, ...rest: [unknown, number, number, number]) {
    const written = real.writeSync(file, ...rest);
    if (lost.size > 0 && nameOf(file) === wal) {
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
for (const method of ["run", "query"] as const) {
  const call = Database.prototype[method] as (...args: unknown[]) => unknown;
  Object.assign(Database.prototype, {
    [method](this: Database, sql: string, ...rest: unknown[]) {
      if (!/^COMMIT$|wal_checkpoint/.test(sql))
        return call.call(this, sql, ...rest);
      step();
      const result = call.call(this, sql, ...rest);
      step();
      return result;
    },
  });
}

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

const acknowledged: Record<string, number> = {};
const cuts: Cut[] = [];
let cutting = false;
let everLost: number[] = [];
function step() {
  if (!cutting) return;
  const files: Record<string, string> = {};
  const noted: string[] = [];
  for (const name of fs.readdirSync(directory).sort()) {
    if (!/^(hub|log|copy)\.sqlite(-wal|-run|-note)?$/.test(name)) continue;
    files[name] = readFileSync(at(name)).toString("base64");
    const main = name.replace(/-note$/, "");
    if (main !== name && hub.isNoted(at(main))) noted.push(main);
  }
  const save = (pages: Iterable<number>, neverWrittenAgain: boolean) => {
    const cut = {
      files: { ...files, [wal]: withoutLost(pages).toString("base64") },
      noted,
      acknowledged: { ...acknowledged },
      neverWrittenAgain,
    };
    if (!cuts.some((known) => Bun.deepEquals(known, cut))) cuts.push(cut);
  };
  save(lost, false);
  save(everLost, true);
}

const { nextStart, VIEWERS } = await import("./lost-flush-hub.ts");
const hub = await nextStart(directory, copied === "copy");

/** With `lagging`, the Hub first runs without its copy, which then misses the
 * changes of that run and is brought up to date by the next start. */
async function writeErrorAndNextStart(lagging: boolean) {
  await hub.provision();
  {
    await using first = await hub.start();
    for (const viewer of VIEWERS)
      acknowledged[viewer] = await first.grant(viewer);
    onDisk = readFileSync(at(wal));
    failing = true;
    await assert.rejects(first.grant(VIEWERS[0]));
    assert(!failing, "The write error was not met");
    inMemory = readFileSync(at(wal));
    for (let number = 0; number * page < inMemory.length; number += 1)
      if (!pageOf(onDisk, number).equals(pageOf(inMemory, number)))
        lost.add(number);
    everLost = [...lost];
  }
  if (lagging) {
    await using alone = await (await nextStart(directory, false)).start();
    acknowledged[VIEWERS[0]] = await alone.grant(VIEWERS[0]);
  }
  cutting = true;
  {
    await using next = await hub.start();
    for (const viewer of VIEWERS)
      acknowledged[viewer] = await next.grant(viewer);
  }
  cutting = false;
  writeFileSync(at("cuts.json"), JSON.stringify(cuts));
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
      message: `${error.message}`,
    }),
  );
  writeFileSync(at("outcome.json"), JSON.stringify(outcome));
}

if (command === "cuts" || command === "cuts-lagging")
  await writeErrorAndNextStart(command === "cuts-lagging");
else if (command === "start") await report("reconcile");
else if (command === "remake-copy") {
  hub.remakeCopy();
  await report("reconcile");
} else {
  await hub.rebuildLog();
  await report("restore");
}
