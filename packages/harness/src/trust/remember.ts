// Scope: adding to what a machine knows of Jig's keys and withdrawals. What
// was read is added under the install lock to what is on the disk then, so two
// commands at once lose nothing of each other. It is kept also when the
// release that came with it is turned down: a machine forgets nothing.
import { harnessDir, type InstallationRecord } from "../record.ts";
import { declined, errorName, ok, type Outcome, refuse } from "../refusal.ts";
import { holdInstallLock } from "../switch/lock.ts";
import type { Caller } from "../trusted-file.ts";
import { type Known, readKnown, writeSeen } from "./seen.ts";

/** How long a command waits for another one that installs. */
const WAIT_MS = 5_000;

export interface Knower {
  readonly home: string;
  readonly caller: Caller;
  readonly record: Pick<InstallationRecord, "keyChanges"> | undefined;
}

/** Writes what `before` became, when it became another. The caller holds the install lock. */
export function keep(home: string, before: Known, after: Known): void {
  if (JSON.stringify(before.seen) !== JSON.stringify(after.seen))
    writeSeen(home, after.seen);
}

/** Has `add` add to what this machine knows, and keeps it. */
export async function remember(
  { home, caller, record }: Knower,
  add: (known: Known) => Outcome<Known>,
): Promise<Outcome<Known>> {
  const lock = await holdInstallLock(harnessDir(home), WAIT_MS);
  if (!lock.ok) return lock;
  using _held = lock.value;
  const before = readKnown(home, caller, record);
  if (!before.ok) return before;
  if (before.value === undefined)
    return declined("this installation follows no channel of Jig's");
  const after = add(before.value);
  if (!after.ok) return after;
  try {
    keep(home, before.value, after.value);
    return ok(after.value);
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `what this machine learnt of Jig's keys could not be kept (${errorName(error)}), so nothing goes on from it`,
    );
  }
}
