// The recorded time of each test file, by which CI's sharded test legs are cut.
//
// `bun test --shard=k/n --timings=<map>` sorts the test files by path and cuts
// the list into n runs of about equal recorded time, so which files a shard
// takes depends on the map. Two shards of one run that read different maps, or
// one that reads none, leave a file that no shard runs. Bun reads a missing
// map as no map, without a word, so `scripts/test.ts` refuses a sharded run
// whose map it cannot read (`readTimings`).
//
// Each platform has a map of its own: on Windows, where starting a process is
// slow, Linux's times cut worse than the file count does. A folder holds them
// as `<platform>.json`, and GitHub's cache keeps the newest folder.
//
//   pin <folder>
//     Before a run's legs start, one job restores that folder and this makes
//     every map in it readable: one that is absent or unreadable becomes an
//     empty map, by which Bun splits by file count. The job then hands the
//     folder to every leg as one artifact.
//   refresh <folder> <platform> <reports>
//     After a full run on main, blend the times in the legs' JUnit reports
//     into the platform's map. Files that are gone are dropped.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { cli } from "../lib/cli.ts";
import { parseJunitReport } from "../plugin/shared/junit-report.ts";
import {
  extractFileDurations,
  readTimings,
  type Timings,
} from "./test-durations.ts";

export const TIMINGS_PLATFORMS = ["linux", "macos", "windows"] as const;
export type TimingsPlatform = (typeof TIMINGS_PLATFORMS)[number];

/**
 * How far one run's time moves a file's estimate. A slow hosted runner can
 * double the time of every file in its shard, and one such run must not
 * redraw the next one's shards; a file that did change its time is within a
 * tenth of it after seven runs.
 */
const NEW_TIME_WEIGHT = 0.3;

const REPO_ROOT = resolve(import.meta.dir, "..");
const USAGE = `usage: bun scripts/test-timings.ts pin <folder>
       bun scripts/test-timings.ts refresh <folder> ${TIMINGS_PLATFORMS.join("|")} <reports>`;

function writeTimings(path: string, timings: Timings): void {
  const files = Object.fromEntries(
    [...timings].sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ version: 1, files }, null, 1)}\n`);
}

const mapPath = (folder: string, platform: TimingsPlatform): string =>
  join(folder, `${platform}.json`);

/** Make every platform's map in `folder` readable, an unreadable one empty. */
export function pinTimings(folder: string): void {
  for (const platform of TIMINGS_PLATFORMS) {
    const path = mapPath(folder, platform);
    const read = readTimings(path);
    if ("timings" in read) {
      console.log(
        `test-timings: ${platform}: ${read.timings.size} file(s) with a recorded time`,
      );
      continue;
    }
    console.log(
      `test-timings: ${platform}: no map, so its legs split by file count (${read.problem})`,
    );
    writeTimings(path, new Map());
  }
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

function reportDurations(
  path: string,
): ReturnType<typeof extractFileDurations> {
  try {
    return extractFileDurations(parseJunitReport(readFileSync(path, "utf8")));
  } catch (error) {
    return { problem: error instanceof Error ? error.message : String(error) };
  }
}

/** The file times in every JUnit report below `folder`; an unreadable report is named and left out. */
export function measuredTimings(folder: string): Timings {
  const measured = new Map<string, number>();
  const reports = existsSync(folder)
    ? readdirSync(folder, { recursive: true })
        .map(String)
        .filter((entry) => entry.endsWith(".xml"))
    : [];
  for (const report of reports) {
    const read = reportDurations(join(folder, report));
    if ("problem" in read)
      console.error(`test-timings: ${report} is left out: ${read.problem}`);
    else
      for (const { file, seconds } of read.files)
        measured.set(file, seconds * 1000);
  }
  return measured;
}

function refreshTimings(
  folder: string,
  platform: TimingsPlatform,
  reports: string,
): void {
  const path = mapPath(folder, platform);
  const read = readTimings(path);
  const measured = measuredTimings(reports);
  const timings = blendTimings(
    "timings" in read ? read.timings : new Map(),
    measured,
    (file) => existsSync(join(REPO_ROOT, file)),
  );
  writeTimings(path, timings);
  console.log(
    `test-timings: ${platform}: ${measured.size} file(s) measured, ${timings.size} in the map`,
  );
}

const isPlatform = (value: string | undefined): value is TimingsPlatform =>
  (TIMINGS_PLATFORMS as readonly (string | undefined)[]).includes(value);

if (import.meta.main)
  cli(() => {
    const [command, folder, platform, reports, ...rest] = process.argv.slice(2);
    if (command === "pin" && folder && platform === undefined) {
      pinTimings(folder);
      return 0;
    }
    if (
      command === "refresh" &&
      folder &&
      isPlatform(platform) &&
      reports &&
      !rest.length
    ) {
      refreshTimings(folder, platform, reports);
      return 0;
    }
    console.error(USAGE);
    return 2;
  });
