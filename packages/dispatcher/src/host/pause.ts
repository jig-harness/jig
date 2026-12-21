// Scope: what keeps this host from new work. An operator's pause is one file.
// Each `switch` adds a file of its own and ends only that one, so commands that
// run at the same time cannot end each other's. `resume` ends them all.
import { existsSync, readdirSync, rmSync, watch } from "node:fs";
import { dirname, join } from "node:path";
import { randomId } from "@jig/protocol/hub-client";
import { removePrivate, writePrivate } from "../private-file.ts";

const switches = (pauseFile: string) => `${pauseFile}.switch`;

function hasSwitch(pauseFile: string): boolean {
  try {
    return readdirSync(switches(pauseFile)).length > 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

export const isPausedBy = (pauseFile: string): boolean =>
  existsSync(pauseFile) || hasSwitch(pauseFile);

/** Wake a pending pickup when a pause or package switch begins. */
export function watchPause(pauseFile: string, onPause: () => void) {
  const check = () => {
    if (isPausedBy(pauseFile)) onPause();
  };
  let child: ReturnType<typeof watch> | undefined;
  const observeSwitch = () => {
    if (!child)
      try {
        child = watch(switches(pauseFile), check);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    check();
  };
  const parent = watch(dirname(pauseFile), observeSwitch);
  try {
    observeSwitch();
  } catch (error) {
    parent.close();
    child?.close();
    throw error;
  }
  return () => {
    parent.close();
    child?.close();
  };
}

/** Pause for one switch. What it returns ends this pause and no other. `resume`
 * may have ended it before. */
export function pauseForSwitch(pauseFile: string): () => void {
  const mine = join(switches(pauseFile), randomId());
  writePrivate(mine, "");
  return () => {
    if (existsSync(mine)) removePrivate(mine);
  };
}

export function endPauses(pauseFile: string) {
  rmSync(pauseFile, { force: true });
  rmSync(switches(pauseFile), { recursive: true, force: true });
}
