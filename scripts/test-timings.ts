// The recorded time of each test file, by which a sharded run can be cut.
//
// CI records the times and splits its legs by file count
// (.github/workflows/gates.yml). `bun test --shard=k/n --timings=<map>` sorts
// the test files by path and cuts the list into n runs of about equal recorded
// time, so neighbouring files share a shard, and those that start many
// processes slow each other past their time limits: the recorded time does not
// say how many processors a file needs.
//
// Which files a shard takes depends on the map. Two shards of one run that read
// different maps, or one that reads none, can leave a file that no shard runs. Bun
// reads a missing map as no map, without a word, so `scripts/test.ts` refuses a
// sharded run whose map it cannot read (`readTimings`).
//
//   check <map>
//     Whether a run can be cut by the map: asked once, before any shard
//     starts, so that every shard reads that map or none does.
//   refresh <map> <folder>
//     After a full run on main, blend the times its legs wrote to `folder`
//     (`JIG_TEST_MEASURED_TIMINGS`) into the map, and drop files that are gone.
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { cli } from "../lib/cli.ts";
import { couldNotCheck } from "../lib/findings.ts";
import { readTimings, type Timings, writeTimings } from "./test-durations.ts";

/**
 * How far one run's time moves a file's estimate. A slow hosted runner can
 * double the time of every file in its shard, and one such run must not
 * redraw the next one's shards; a file that did change its time is within a
 * tenth of it after seven runs.
 */
const NEW_TIME_WEIGHT = 0.3;

const REPO_ROOT = resolve(import.meta.dir, "..");
const USAGE = `usage: bun scripts/test-timings.ts check <map>
       bun scripts/test-timings.ts refresh <map> <folder>`;

/** Whether the legs can be cut by the map at `path`: an empty one says nothing. */
function check(path: string): number {
  const read = readTimings(path);
  if ("timings" in read && read.timings.size > 0) {
    console.log(`test-timings: ${read.timings.size} file(s) with a time`);
    return 0;
  }
  const why = "problem" in read ? read.problem : "it holds no file";
  console.log(`test-timings: the legs split by file count: ${why}`);
  return 1;
}

/** `previous` moved towards `measured`, holding only the files that `exists` knows. */
export function blendTimings(
  previous: Timings,
  measured: Timings,
  exists: (file: string) => boolean,
): Timings {
  const blended = new Map([...previous, ...measured]);
  for (const [file, time] of measured) {
    const before = previous.get(file) ?? time;
    blended.set(file, Math.round(before + (time - before) * NEW_TIME_WEIGHT));
  }
  return new Map([...blended].filter(([file]) => exists(file)));
}

/**
 * The times of one run, from the map each of its legs wrote below `folder`.
 * Every file runs in one leg, so a file in two of them says that the legs were
 * not cut by one map, and there is no time to keep.
 */
function measuredTimings(
  folder: string,
): { timings: Timings } | { problem: string } {
  const timings = new Map<string, number>();
  const legs = existsSync(folder)
    ? readdirSync(folder, { recursive: true })
        .map(String)
        .filter((entry) => entry.endsWith(".json"))
        .sort()
    : [];
  for (const leg of legs) {
    const read = readTimings(join(folder, leg));
    if ("problem" in read) return { problem: `${leg}: ${read.problem}` };
    for (const [file, time] of read.timings) {
      if (timings.has(file))
        return { problem: `${leg}: ${file} also ran in another leg` };
      timings.set(file, time);
    }
  }
  return timings.size > 0 ? { timings } : { problem: `no times in ${folder}` };
}

function refresh(path: string, folder: string): number {
  const measured = measuredTimings(folder);
  if ("problem" in measured)
    return couldNotCheck("test-timings", measured.problem);
  // A map that cannot be read starts anew: no leg can use it either.
  const previous = readTimings(path);
  const timings = blendTimings(
    "timings" in previous ? previous.timings : new Map(),
    measured.timings,
    (file) => existsSync(join(REPO_ROOT, file)),
  );
  writeTimings(path, timings);
  console.log(
    `test-timings: ${measured.timings.size} file(s) measured, ${timings.size} in the map`,
  );
  return 0;
}

if (import.meta.main)
  cli(() => {
    const [command, map, folder, ...rest] = process.argv.slice(2);
    if (command === "check" && map && folder === undefined) return check(map);
    if (command === "refresh" && map && folder && !rest.length)
      return refresh(map, folder);
    console.error(USAGE);
    return 2;
  });
