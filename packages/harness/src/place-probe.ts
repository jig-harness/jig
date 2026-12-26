// Scope: whether the private places of the home directory open from here,
// asked by a child of the harness. The child starts the way a pass does, and
// one that waits on a file system that never answers can be ended, which a
// call inside the doctor could not. Each answer is printed as it is known, so
// the places that did answer are kept.
import { constants } from "node:fs";
import { access, open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { run } from "../../../plugin/shared/proc.ts";
import type { Environment } from "./agent-env.ts";
import { PRIVATE_IN_HOME } from "./private-places.ts";
import { errorName, EXIT } from "./refusal.ts";
import { selfCommand } from "./self.ts";

/** The harness's internal command that asks after the places. */
export const PLACES_COMMAND = "probe-places";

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
    return isDirectory && (await searchable(path))
      ? untested("it cannot be listed, but a file in it may open by name")
      : { is: "denied" };
  }
}

/** The child's part: one line for each place, its name, what was found and why it is unknown. */
export async function printPlaces(): Promise<number> {
  const home = process.env.HOME || homedir();
  await Promise.all(
    PRIVATE_IN_HOME.map(async (place) => {
      const reach = await placeReach(join(home, place));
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
  command: readonly string[] = selfCommand([PLACES_COMMAND]),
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
