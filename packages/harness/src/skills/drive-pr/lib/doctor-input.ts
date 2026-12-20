/** Collect the process, drive-state and worktree evidence the doctor classifies. */
import { currentMs, parseMs } from "../../../../../../plugin/shared/time.ts";
import { samePidNamespace } from "./claim.ts";
import { type DoctorInput, noLiveDriver, stallThresholdMs } from "./doctor.ts";
import type { LockRow } from "./lock-listing.ts";
import {
  findPassChild,
  type PassChildAnswer,
  type ProcRow,
} from "./pass-child.ts";
import { cancelledRecoveryRecord } from "./state/park-frame.ts";
import { readStateSnapshot } from "./state/snapshot.ts";
import { gatherWorktreeLeftovers } from "./worktree-leftovers.ts";

/**
 * Assemble one row's `DoctorInput` — the I/O `classifyDrive` never does.
 *
 * `procs` is the ONE process-table snapshot the whole sweep shares
 * (`snapshotProcesses`), or `null` when that probe could not run — which is
 * `passChild`'s own fail-closed answer, so no separate signalling is needed.
 */
export async function gatherDoctorInput(
  stateDir: string,
  row: LockRow,
  selfPath: string,
  procs: readonly ProcRow[] | null,
): Promise<DoctorInput> {
  const snapshot = readStateSnapshot(stateDir, row.key);
  const rawProgressAgeMs =
    snapshot.ok && snapshot.state.lastProgressAt !== ""
      ? currentMs() - parseMs(snapshot.state.lastProgressAt)
      : null;
  // A FUTURE `lastProgressAt` (clock skew between the machine that stamped it
  // and this one, or a corrupted/hand-edited stored state) makes the subtraction
  // go negative, which reads as "definitely not stale" and — combined with a
  // `passChild` this machine has no way to confirm — reaches `HEALTHY`. `null`
  // is the honest answer: this classifier has no basis for believing progress
  // is fresher than "now" permits, so it is treated exactly like "never
  // recorded" rather than like the freshest possible stamp.
  const progressAgeMs =
    rawProgressAgeMs !== null && rawProgressAgeMs < 0 ? null : rawProgressAgeMs;
  // `''` is a LEGAL `ClaimDiag.worktree` (`claim.ts` only checks `typeof ===
  // 'string'`) — `drive.ts` writes it when `git rev-parse --show-toplevel`
  // itself failed at acquisition time. Read as `null`, not as a worktree path:
  // `''` handed to `git -C '' …` resolves to THIS process's own cwd, not "no
  // worktree", which turned an unrelated dirty operator cwd into a stranger's
  // reported leftovers.
  const worktreePath =
    row.diag?.worktree === undefined || row.diag.worktree === ""
      ? null
      : row.diag.worktree;
  const isLocal = samePidNamespace(row);
  // `passChild` is a pure walk over the shared snapshot — no subprocess of its
  // own, so it costs nothing to compute for every row. Gated on `isLocal`: a
  // foreign-host claim's `pid` is a number in a DIFFERENT machine's process
  // table, and walking it against THIS machine's `procs` snapshot would either
  // find nothing (a false `false`, manufacturing a WEDGED alarm `--stop` cannot
  // act on) or — worse — find a LOCAL process that happens to share the same
  // pid number and has children of its own (a false `true`, reporting a drive
  // that isn't even on this machine as `HEALTHY`).
  const passChild: PassChildAnswer =
    isLocal && procs !== null && row.pid !== null
      ? findPassChild(row.pid, procs)
      : null;
  // The leftovers probe is FOUR `git` subprocesses, and `classifyDrive` reads
  // it on exactly one branch — the one `noLiveDriver` guards. Skipping it
  // elsewhere keeps the cost of the plain listing (which a status board polls)
  // proportional to the drives whose verdict can actually turn on it, rather
  // than to the whole fleet. The predicate is IMPORTED from the classifier
  // rather than restated here, so there is no second copy to drift out of step
  // with its precedence order.
  const leftovers =
    worktreePath !== null && isLocal && noLiveDriver(row.state)
      ? await gatherWorktreeLeftovers(worktreePath, process.cwd())
      : null;
  return {
    lockState: row.state,
    processConfirmedGone: row.holderGone === true,
    progressAgeMs,
    stateReadable: snapshot.ok,
    passChild,
    quotaPark: snapshot.ok ? snapshot.state.quotaPark : null,
    parkedCount: snapshot.ok ? snapshot.state.parked.length : 0,
    parkedQuestions: snapshot.ok
      ? snapshot.state.parked.map((p) => p.reason)
      : [],
    cancelledCiRecovery: snapshot.ok
      ? cancelledRecoveryRecord(snapshot.state.parked)
      : undefined,
    leftovers,
    stallThresholdMs: stallThresholdMs(),
    pr: row.key,
    worktreePath,
    selfPath,
    hostIsLocal: isLocal,
  };
}
