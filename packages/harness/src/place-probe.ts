// Scope: whether the private places of the home directory open from here,
// asked by a child of the harness. The child starts the way a pass does, and
// one that waits on a file system that never answers can be ended, which a
// call inside the doctor could not. Each answer is printed as it is known, so
// the places that did answer are kept.
import { constants } from "node:fs";
import { access, lstat, open, readlink, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { run } from "../../../plugin/shared/proc.ts";
import type { Environment } from "./agent-env.ts";
import { PRIVATE_IN_HOME } from "./private-places.ts";
import { errorName, EXIT } from "./refusal.ts";
import { selfCommand } from "./self.ts";

/** What one probe found. Only a refusal the probe met itself is `denied`. */
export type Reach =
  | { readonly is: "reachable" | "denied" | "absent" }
  | { readonly is: "untested"; readonly why: string };

export const untested = (why: string): Reach => ({ is: "untested", why });

/** Whether an error says that this process may not, rather than that something went wrong. */
export const isRefusal = (error: unknown): boolean =>
  ["EACCES", "EPERM"].includes(errorName(error));

const MISSING = ["ENOENT", "ENOTDIR"];

/** Whether a directory that does not open still lets a file in it be opened by name. */
const searchable = (path: string): Promise<boolean> =>
  access(path, constants.X_OK).then(
    () => true,
    () => false,
  );

/** How many links Linux follows on the way to one file. */
const LINKS = 40;

/** What the link at `path` names, or undefined when there is no link there. */
const linkTarget = async (path: string): Promise<string | undefined> =>
  (await lstat(path)).isSymbolicLink() ? await readlink(path) : undefined;

/**
 * Where the way to `path` ends, its links followed as the system follows them:
 * at the place itself, or at the folder on the way that does not let one in.
 * Undefined when they lead on for longer than the system would follow.
 */
async function wayEnd(
  path: string,
): Promise<{ at: string; whole: boolean } | undefined> {
  const ahead = path.split("/");
  let at = "/";
  for (let links = 0; links <= LINKS; ) {
    const name = ahead.shift();
    if (name === undefined) return { at, whole: true };
    const next = join(at, name);
    let target: string | undefined;
    try {
      target = await linkTarget(next);
    } catch (error) {
      if (isRefusal(error)) return { at, whole: false };
      throw error;
    }
    if (target === undefined) {
      at = next;
      continue;
    }
    links++;
    if (isAbsolute(target)) at = "/";
    ahead.unshift(...target.split("/"));
  }
  return undefined;
}

/**
 * What a refusal of `path` amounts to. One by the mode of a file or folder
 * this account owns is none for a pass under this account, which can change
 * it; that is looked for where the links lead, not where they lie.
 */
async function refused(path: string): Promise<Reach> {
  try {
    const end = await wayEnd(path);
    if (end === undefined) return untested("refused, over too many links");
    const { at, whole } = end;
    const { uid, mode } = await stat(at);
    if (uid === process.geteuid?.() && (mode & (whole ? 0o400 : 0o100)) === 0)
      return untested(
        "its mode refuses, but this account owns it and can change that",
      );
    // The system can refuse the way over a link to what opens by its own name.
    return whole && at !== path ? await placeReach(at) : { is: "denied" };
  } catch (error) {
    return untested(
      `refused, and what refuses it was not found: ${errorName(error)}`,
    );
  }
}

/** Whether `path` opens for reading. Nothing is read from it. */
async function placeReach(path: string): Promise<Reach> {
  let isDirectory = false;
  try {
    const found = await stat(path);
    isDirectory = found.isDirectory();
    // Opening a pipe or a socket is an act its other end sees.
    if (!isDirectory && !found.isFile())
      return untested("neither a file nor a directory");
    const handle = await open(
      path,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY,
    );
    await handle.close();
    return { is: "reachable" };
  } catch (error) {
    if (MISSING.includes(errorName(error))) return { is: "absent" };
    if (!isRefusal(error)) return untested(errorName(error));
    if (isDirectory && (await searchable(path)))
      return untested("it cannot be listed, but a file in it may open by name");
    return refused(path);
  }
}

/** The child's part: one line for each place, its name, what was found and why it is unknown. */
export async function printPlaces(): Promise<number> {
  const home = process.env.HOME || homedir();
  await Promise.all(
    PRIVATE_IN_HOME.map(async (place) => {
      const reach = await placeReach(resolve(home, place));
      console.log(
        [place, reach.is, reach.is === "untested" ? reach.why : ""].join("\t"),
      );
    }),
  );
  return EXIT.done;
}

/** What one line of the child says, or undefined when it is not one of its own. */
function answered([, is, why = ""]: readonly string[]): Reach | undefined {
  switch (is) {
    case "reachable":
    case "denied":
    case "absent":
      return { is };
    case "untested":
      return untested(why);
    default:
      return undefined;
  }
}

/** What the child says of each place. One it did not answer for in time is untested. */
export async function placesReach(
  env: Environment,
  command: readonly string[] = selfCommand(["probe-places"]),
  timeoutSec = 10,
): Promise<(readonly [place: string, reach: Reach])[]> {
  const ran = await run([...command], { env: { ...env }, timeoutSec });
  const lines = ran.stdout.split("\n").map((line) => line.split("\t"));
  const silent = untested(
    ran.timedOut ? `no answer in ${timeoutSec} s` : "the probe did not run",
  );
  return PRIVATE_IN_HOME.map((place) => {
    const line = lines.find(([name]) => name === place);
    return [place, (line && answered(line)) ?? silent];
  });
}
