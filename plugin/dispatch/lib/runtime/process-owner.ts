/** Mirror a run's witnessed process identities in its checkout's owner. */
import { realpathSync } from "node:fs";
import { sharedGcLock } from "../../../shared/gc-lock.ts";
import type { ProcessIdentity } from "../../../shared/liveness.ts";
import { gitDirOf } from "../../../shared/orca-workspace/hooks.ts";
import {
  localContext,
  withLimit,
} from "../../../shared/orca-workspace/runner.ts";
import {
  withProcessOwnerLock,
  readWorktreeOwner,
  writeWorktreeOwner,
} from "../../../shared/process-worktree-owner.ts";
import { failed, ok, type Outcome } from "../../../shared/outcome.ts";
import type { LaunchRecord } from "../launches.ts";

const OWNER_TIMEOUT_MS = 5000;

export async function rememberProcessOwner(
  record: LaunchRecord,
  identity: ProcessIdentity,
): Promise<Outcome<void>> {
  if (record.runtime !== "process" || record.workspace === null)
    return ok(undefined);
  let release: (() => void) | undefined;
  try {
    const repository = realpathSync(record.repoPath);
    const path = record.workspace.path;
    const host = withLimit(
      localContext(() => undefined),
      OWNER_TIMEOUT_MS,
    );
    release = sharedGcLock("worktrees");
    const locked = await withProcessOwnerLock(
      host,
      repository,
      async () => {
        const admin = gitDirOf({ host }, path);
        const read = readWorktreeOwner(admin);
        if (!read.ok) return read;
        // A recovery may run in a checkout without a process owner.
        const owner = read.value;
        if (owner === null) return ok(undefined);
        if (owner.repository !== repository)
          return failed(
            "owner-changed",
            "the process worktree's owner names another repository",
          );
        const present = owner.processes.some(
          (seen) =>
            seen.hostId === identity.hostId &&
            seen.bootId === identity.bootId &&
            seen.pid === identity.pid &&
            seen.start === identity.start,
        );
        // A record from before `pending` was kept has no per-launch association,
        // so leaving it absent keeps every launch unwitnessed until the grace
        // ends. Clearing it here would let collection run before another
        // legacy launch publishes its identity.
        const pending = owner.pending?.filter((id) => id !== record.id);
        return writeWorktreeOwner(admin, {
          ...owner,
          launches: [...new Set([...owner.launches, record.id])],
          ...(pending === undefined ? {} : { pending }),
          processes: present ? owner.processes : [...owner.processes, identity],
        });
      },
      OWNER_TIMEOUT_MS,
    );
    return (
      locked?.value ??
      failed("owner-busy", "the worktree owner publication lock is busy")
    );
  } catch (error) {
    return failed(
      "owner-unreadable",
      "the run could not update its worktree's owner",
      error,
    );
  } finally {
    release?.();
  }
}
