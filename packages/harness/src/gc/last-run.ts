/**
 * The verdict on the last run, from its receipts: the check
 * `jig doctor` reports as `gc:last-run`.
 */
import { readReceipt } from "./receipts.ts";
import type { LastRun } from "./scheduler/job-status.ts";
import type { Receipt } from "./types.ts";

/** One check `jig doctor` reports. */
export interface DoctorCheck {
  /** Its stable name, such as `gc:<what>`, `plugin:<tool>` or `harness`. */
  id: string;
  /** `skip` where the check does not apply on this machine or could not be made; `warn` for what a person should look at that does not fail the machine. */
  status: "pass" | "fail" | "skip" | "warn";
  detail: string;
  /** For a failure: the command that fixes it, or what to do. */
  fix?: string;
}

/** Receipts read back for a run of failed runs: each can be large, and a host failing for days holds thousands. */
const FAILED_RUN_READ = 100;

/** Whether a run passed: it completed with exit 0. */
function passed(receipt: Receipt): boolean {
  return receipt.completed && receipt.exitStatus === 0;
}

/**
 * The newest receipt that reads, for `jig status` and `jig doctor`; `paths`
 * are the receipts' files, oldest first, as `receiptPaths` returns them. A
 * failed run carries its reason and the failed runs in a row it ends. Every
 * file read, an unreadable one included, spends one of `FAILED_RUN_READ`; a
 * run still going when they are spent is `capped`, and so is one whose
 * earlier receipt does not read, so the count is at least as long as
 * recorded. If no receipt reads within the limit, the last run is unknown.
 */
export function lastRunOf(paths: readonly string[]): LastRun | null {
  const newestFirst = paths.slice(-FAILED_RUN_READ).reverse();
  let newest: { at: number; receipt: Receipt } | null = null;
  for (let at = 0; at < newestFirst.length; at++) {
    const receipt = readReceipt(newestFirst[at] as string);
    // A receipt that does not read is no evidence of a run; the one before it may be.
    if (!receipt.ok) continue;
    newest = { at, receipt: receipt.value };
    break;
  }
  if (newest === null)
    return newestFirst.length < FAILED_RUN_READ
      ? null
      : {
          runId: "",
          startedAt: "",
          completed: false,
          exitStatus: 0,
          path: newestFirst[0] as string,
          unread: newestFirst.length,
        };
  const last: LastRun = {
    runId: newest.receipt.runId,
    startedAt: newest.receipt.startedAt,
    completed: newest.receipt.completed,
    exitStatus: newest.receipt.exitStatus,
    path: newestFirst[newest.at] as string,
    ...(newest.receipt.failure === undefined
      ? {}
      : { reason: newest.receipt.failure.reason }),
  };
  if (passed(newest.receipt)) return last;
  let runs = 1;
  let since = newest.receipt.startedAt;
  let capped = false;
  for (let at = newest.at + 1; ; at++) {
    if (at >= newestFirst.length) {
      // Files left unread: the run may be longer than counted.
      capped = at < paths.length;
      break;
    }
    const earlier = readReceipt(newestFirst[at] as string);
    if (!earlier.ok) {
      // It may be a failed run continuing the streak: at least as long as counted.
      capped = true;
      break;
    }
    if (passed(earlier.value)) break;
    runs++;
    since = earlier.value.startedAt;
  }
  return { ...last, failing: { runs, since, capped } };
}

/** The failed runs in a row a failed last run ends, when there is more than the one. */
function failedRunText(failing: LastRun["failing"]): string {
  if (failing === undefined || failing.runs < 2) return "";
  return `; ${failing.capped ? "at least " : ""}${failing.runs} runs in a row have failed, since ${failing.since}`;
}

/** The last run's receipt: passes when it completed with exit 0, skipped with none yet. */
export function lastRunCheck(name: string, last: LastRun | null): DoctorCheck {
  const id = `${name}:last-run`;
  if (last === null) return { id, status: "skip", detail: "no receipt yet" };
  if (last.unread !== undefined)
    return {
      id,
      status: "fail",
      detail: `could not read any of the newest ${last.unread} receipts, so the last run is unknown`,
      fix: `jig gc receipts`,
    };
  if (last.completed && last.exitStatus === 0)
    return { id, status: "pass", detail: `${last.runId}, exit 0` };
  const outcome = last.completed
    ? `${last.runId} exited ${last.exitStatus}`
    : `${last.runId} did not complete: it is still running, or it stopped before it finished`;
  return {
    id,
    status: "fail",
    detail: `${outcome}${last.reason === undefined ? "" : `: ${last.reason}`}${failedRunText(last.failing)}`,
    fix: `jig gc receipts ${last.runId}`,
  };
}
