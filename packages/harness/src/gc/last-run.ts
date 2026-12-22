/**
 * The verdict on the last run, from its receipts: the check
 * `jig doctor` reports as `gc:last-run`.
 */
import type { LastRun } from "./scheduler/job-status.ts";

/** One check `jig doctor` reports. */
export interface DoctorCheck {
  /** Its stable name, such as `gc:<what>`, `plugin:<tool>` or `harness`. */
  id: string;
  /** `skip` where the check does not apply on this machine; `warn` for what a person should look at that does not fail the machine. */
  status: "pass" | "fail" | "skip" | "warn";
  detail: string;
  /** For a failure: the command that fixes it, or what to do. */
  fix?: string;
}

/** The last run's receipt: passes when it completed with exit 0, skipped with none yet. */
export function lastRunCheck(name: string, last: LastRun | null): DoctorCheck {
  const id = `${name}:last-run`;
  if (last === null) return { id, status: "skip", detail: "no receipt yet" };
  if (last.unread !== undefined)
    return {
      id,
      status: "fail",
      detail: `the newest ${last.unread} receipts hold no run that completed, so the last run is unknown`,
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
    detail: `${outcome}${last.reason === undefined ? "" : `: ${last.reason}`}`,
    fix: `jig gc receipts ${last.runId}`,
  };
}
