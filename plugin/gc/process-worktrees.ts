/** Process evidence for checkouts whose opener shares admission. */
import { resolve } from "node:path";
import { isAlive, type ProcessIdentity } from "../shared/liveness.ts";
import { failed, ok, type Outcome } from "../shared/outcome.ts";
import {
  readWorktreeOwner,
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
  return deadProcesses(owner?.processes ?? []);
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
