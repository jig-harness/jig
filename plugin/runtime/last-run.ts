/**
 * The verdict on a component's last run, from its receipts: the check
 * `jig doctor` reports as `<component>:last-run`.
 */
import type { DoctorCheck, LastRun } from "./component.ts";

/** The last run's receipt: passes when it completed with exit 0, skipped with none yet. */
export function lastRunCheck(name: string, last: LastRun | null): DoctorCheck {
  const id = `${name}:last-run`;
  if (last === null) return { id, status: "skip", detail: "no receipt yet" };
  if (last.unread !== undefined)
    return {
      id,
      status: "fail",
      detail: `the newest ${last.unread} receipts hold no run that completed, so the last run is unknown`,
      fix: `jig receipts ${name}`,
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
    fix: `jig receipts ${name} ${last.runId}`,
  };
}
