import type { LaunchRecord, LaunchState } from "./launches.ts";

/** Whether a record starts a drive's headless pass, whose exit is its answer. */
export function isDrive(record: Pick<LaunchRecord, "action">): boolean {
  return record.action === "rearm" || record.action === "takeover";
}

/** Whether a record starts an interactive pickup session rather than a headless pass. */
export function isInteractive(
  record: Pick<LaunchRecord, "action" | "headless">,
): boolean {
  return record.action === "pickup" && record.headless !== true;
}

/** The states that hold their stage and their account's slot. */
export function holds(state: LaunchState): boolean {
  return (
    state.kind === "pending" ||
    state.kind === "alive" ||
    state.kind === "unknown"
  );
}
