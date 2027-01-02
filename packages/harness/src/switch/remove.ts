// Scope: taking the installed harness away: the record first, so that nothing
// half removed is ever in force and nothing starts any more, then the
// launcher, the dispatcher's entry, every release and the lock. The release
// whose program does this goes last, so that it can be run again after it was
// cut off. Only names that `jig` gives are removed; what an operator put beside
// them stays and is named.
import {
  existsSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { errnoCode } from "../../../../plugin/shared/errors.ts";
import { clientsDir } from "../clients/types.ts";
import { dispatcherEntry, launcherRoot } from "../launcher-copy.ts";
import { harnessDir, recordPath } from "../record.ts";
import { ok, type Outcome, type Refusal, refuse } from "../refusal.ts";
import { exclusiveInstallLock } from "../shared/gc-lock.ts";
import { pause } from "../time.ts";
import { downloadsDir } from "../trust/fetch-release.ts";
import { trustPath } from "../trust/seen.ts";
import { isWithin } from "../trusted-file.ts";
import { recordBytes, RELEASE_FOLDER } from "./change.ts";
import { registrations } from "./dispatcher.ts";
import { removeDurably, STAGING, writeDurably } from "./durable.ts";
import { type RunningProcess, runningProcesses } from "./in-use.ts";
import { installLockFile, startLockFile } from "./lock.ts";
import { pendingPath } from "./pending.ts";

/** The program that runs this, where its folder really is. */
const runningFile = (): string => realpathSync(process.execPath);

/** Everything in the harness folder of `home`, as what `jig` wrote, in the order it goes, and what it did not write. */
function contentOf(home: string): { ours: string[]; others: string[] } {
  const dir = harnessDir(home);
  const first = [
    recordPath(home),
    pendingPath(home),
    dispatcherEntry(home),
    launcherRoot(home),
    registrations(home),
    startLockFile(dir),
    downloadsDir(home),
    trustPath(home),
  ];
  const lock = installLockFile(dir);
  const found = existsSync(dir)
    ? readdirSync(dir).map((name) => ({ name, path: join(dir, name) }))
    : [];
  const releases = found
    .filter(({ name }) => RELEASE_FOLDER.test(name) || name.startsWith(STAGING))
    .map(({ path }) => path);
  const own = releases.filter((path) => isWithin(path, runningFile()));
  const ours = [
    ...first,
    ...releases.filter((path) => !own.includes(path)),
    ...own.flatMap((path) => [
      ...readdirSync(path)
        .filter((name) => name !== "jig")
        .map((name) => join(path, name)),
      path,
    ]),
    lock,
  ];
  return {
    ours: ours.filter((path) => existsSync(path)),
    others: found
      .map(({ path }) => path)
      .filter((path) => !ours.includes(path)),
  };
}

/** The processes of `running` that name one of `paths`, without this command itself. */
const usersOf = (
  running: readonly RunningProcess[],
  paths: readonly string[],
): readonly RunningProcess[] =>
  running.filter(
    ({ pid, command }) =>
      // The launcher that started this command waits for its end.
      ![process.pid, process.ppid].includes(pid) &&
      paths.some((path) => command.includes(path)),
  );

/** Why the installation of `home` cannot go now, or `undefined`. `starting` are paths that only a program on its way to a release names. */
export function removalProblem(
  home: string,
  starting: readonly string[] = [],
): Refusal | undefined {
  const releases = contentOf(home).ours.filter((path) =>
    RELEASE_FOLDER.test(path.slice(harnessDir(home).length + 1)),
  );
  if (releases.length === 0) return undefined;
  const running = runningProcesses();
  if (running === undefined)
    return refuse(
      "dependency-unavailable",
      "whether anything still runs from the installed harness cannot be told, so it stays",
    );
  const users = usersOf(running, [...releases, ...starting]);
  return users.length === 0
    ? undefined
    : refuse(
        "dependency-unavailable",
        `process ${users.map(({ pid }) => pid).join(", ")} still runs from the installed harness; stop the dispatcher and let every run end, then run this again`,
      );
}

/** How long a program that read the record before it went gets to start, or to end. */
const STARTING_MS = 5_000;

/**
 * Takes the installation out of force, so that nothing starts from it any
 * more, and gives the way to put it back. What read the record just before is
 * waited for; when something runs from a release after all, the record returns
 * and the removal is refused. The caller holds the install lock.
 */
export async function takeOutOfForce(
  home: string,
): Promise<Outcome<() => void>> {
  const path = recordPath(home);
  const before = await exclusiveInstallLock(() => {
    const bytes = recordBytes(home);
    if (bytes !== undefined) removeDurably(path);
    return Promise.resolve(bytes);
  });
  const putBack = () => {
    if (before !== undefined) writeDurably(path, before);
  };
  const starting = [launcherRoot(home), dispatcherEntry(home)];
  const until = performance.now() + STARTING_MS;
  try {
    for (;;) {
      const problem = removalProblem(home);
      const late = problem ?? removalProblem(home, starting);
      if (late === undefined) return ok(putBack);
      if (problem !== undefined || performance.now() >= until) {
        putBack();
        return late;
      }
      await pause(100);
    }
  } catch (error) {
    putBack();
    throw error;
  }
}

/** Removes a folder that is empty, and leaves any other. */
export function removeEmpty(path: string): void {
  try {
    rmdirSync(path);
  } catch (error) {
    if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(errnoCode(error) ?? ""))
      throw error;
  }
}

/** Removes the installed harness of `home`, or says what would go; the caller holds the install lock. */
export function removeHarness(home: string, confirm: boolean): string {
  const dir = harnessDir(home);
  const { ours } = contentOf(home);
  if (confirm) {
    for (const path of ours)
      if (path === recordPath(home)) removeDurably(path);
      else rmSync(path, { recursive: true, force: true });
    // The attempts' records are gone once nothing of an attempt is left.
    for (const folder of ["attempts/ended", "attempts"])
      removeEmpty(join(dir, folder));
    removeEmpty(join(clientsDir(home), "scheduler"));
    removeEmpty(clientsDir(home));
    removeEmpty(dir);
    removeEmpty(dirname(dir));
  }
  const { others } = contentOf(home);
  const stay =
    others.length === 0
      ? ""
      : `; no install wrote ${others.join(" and ")}, so that stays`;
  return ours.length === 0
    ? `nothing is installed in ${dir}${stay}`
    : `${dir} ${confirm ? "is" : "would be"} removed, with every release in it${stay}`;
}
