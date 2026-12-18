/** Process evidence for checkouts whose opener shares admission. */
import { resolve } from "node:path";
import { isAlive, type ProcessIdentity } from "../shared/liveness.ts";
import { failed, ok, type Outcome } from "../shared/outcome.ts";
import { currentMs } from "../shared/time.ts";
import {
  readWorktreeOwner,
  worktreeOwnerWrittenMs,
  type ProcessWorktreeOwner,
} from "../shared/process-worktree-owner.ts";
import type { WorktreeIdentity } from "./kinds/worktree-proof.ts";

async function deadProcesses(
  identities: ProcessIdentity[],
): Promise<Outcome<void>> {
  for (const identity of identities) {
    const alive = await isAlive(identity);
    if (!alive.ok) return alive;
    if (alive.value.state !== "dead")
      return failed(
        "process-live",
        `a recorded process is ${alive.value.state}: ${alive.value.reason}`,
      );
  }
  return ok(undefined);
}

/**
 * How long an owner naming a launch whose process is not yet witnessed counts
 * as a start still in progress: an opener publishes the owner with its launch
 * id (on a reattach, beside the identities of earlier launches) and witnesses
 * the new process afterwards, outside admission, rewriting the record when it
 * does. A launch that never gets witnessed stops holding the checkout after
 * this long.
 */
const UNWITNESSED_START_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * The owner record's process identities must all be dead. A checkout with no
 * owner record is held to the same checks as a person's session by the
 * callers. Called under exclusive admission and again after hooks.
 */
export async function processWorktreeIdle(
  repository: string,
  identity: Pick<WorktreeIdentity, "admin" | "name">,
  allowUnowned = false,
): Promise<Outcome<void>> {
  const read = readWorktreeOwner(identity.admin);
  if (!read.ok) return read;
  const owner = read.value;
  if (owner === null && !allowUnowned)
    return failed(
      "owner-missing",
      "the process worktree's owner record is missing",
    );
  if (owner !== null && !ownerMatches(owner, repository, identity.name))
    return failed(
      "owner-mismatch",
      "the process worktree's owner names another repository or branch",
    );
  if (owner !== null && unwitnessedLaunches(owner).length > 0) {
    const written = worktreeOwnerWrittenMs(identity.admin);
    if (!written.ok) return written;
    if (currentMs() - written.value < UNWITNESSED_START_GRACE_MS)
      return failed(
        "owner-starting",
        "the process worktree's owner names a launch whose process is not recorded yet, and was written within the last day",
      );
  }
  return deadProcesses(owner?.processes ?? []);
}

/**
 * A record from before `pending` was kept has no per-launch association, but
 * each witnessed launch adds an identity: while launches outnumber identities,
 * a launch is still unwitnessed, so the record counts as a start in progress
 * for the grace and is judged by its identities afterwards.
 */
function unwitnessedLaunches(owner: ProcessWorktreeOwner): string[] {
  if (owner.pending !== undefined) return owner.pending;
  return owner.launches.length > owner.processes.length ? owner.launches : [];
}

function ownerMatches(
  owner: ProcessWorktreeOwner,
  repository: string,
  branch: string,
): boolean {
  return (
    resolve(owner.repository) === resolve(repository) &&
    (branch === "HEAD" || owner.branch === branch)
  );
}
