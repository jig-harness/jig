// Scope: the releases that an upgrade had to leave because something still ran
// from them. The scheduled collection looks again, so their folders go away
// without waiting for the next upgrade. What an install left that was cut off
// before it changed anything goes the same way.
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { type Place, readRecord } from "../installed.ts";
import { errorName } from "../refusal.ts";
import { pruneReleases, removeUnfinished } from "./change.ts";
import { holdInstallLock } from "./lock.ts";
import { pendingPath } from "./pending.ts";

/** Removes what is unfinished, and each release folder that is neither in force nor kept and that nothing runs from. An install or a change under way keeps all of them. */
export async function pruneEarlier({
  recordPath,
  caller,
}: Pick<Place, "recordPath" | "caller">): Promise<void> {
  const dir = dirname(recordPath);
  const home = dirname(dir);
  if (!existsSync(recordPath)) return;
  const lock = await holdInstallLock(dir);
  if (!lock.ok) return;
  using _held = lock.value;
  const record = readRecord(recordPath, caller);
  if (!record.ok || existsSync(pendingPath(home))) return;
  // Nobody installs now, so this is what one that was cut off left.
  removeUnfinished(dir);
  try {
    for (const folder of pruneReleases(home, record.value))
      process.stderr.write(`jig: removed the earlier release ${folder}\n`);
  } catch (error) {
    process.stderr.write(
      `jig: an earlier release stays in ${dir} (${errorName(error)})\n`,
    );
  }
}
