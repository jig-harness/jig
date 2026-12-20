/** Compatibility formatting for the legacy one-item hand-off command. */
import { currentIso } from "../../../../../../plugin/shared/time.ts";
import {
  type StartResult,
  startWriteDetails,
} from "../../../../../../plugin/shared/tracker/start-for-line.ts";

export type HandOff =
  | {
      handedOver: true;
      issue: string;
      to: string;
      confirmedAt: string | null;
      detail: string;
    }
  | {
      handedOver: false;
      issue: string;
      to: string;
      reason: string;
      earliest: string | null;
      remedy: string;
    };

/** Keep the old command's one-object response for callers using it directly. */
export function handOffResult(start: StartResult): HandOff {
  const { issue, to, assigned, assignedBy, moved, state, until } = start;
  if (start.outcome === "started") {
    return {
      handedOver: true,
      issue,
      to,
      confirmedAt: assigned ? currentIso() : null,
      detail: `${issue} assigned to ${to} by ${assignedBy ?? "the tracker writer"}${moved ? ` and moved to ${state}` : ""}`,
    };
  }
  return {
    handedOver: false,
    issue,
    to,
    reason: [
      start.reason ?? "the issue was not started for the line",
      ...startWriteDetails(start),
    ].join("; "),
    earliest: until ?? null,
    remedy:
      until === undefined
        ? `read ${issue} on the tracker, then run do-item tracker start again`
        : `run do-item tracker start at or after ${until}`,
  };
}
