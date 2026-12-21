// Scope: what keeps this host from new work. An operator's pause is one file.
// Each `switch` adds a file of its own and ends only that one, so commands that
// run at the same time cannot end each other's. `resume` ends them all.
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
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
