/** The shape of one started issue the Linear census reads. */
import { isRecord } from "../../../../../plugin/shared/guards.ts";
import { parseMs } from "../../../../../plugin/shared/time.ts";

/** A started issue node: its id, key and a readable start time. */
export function isStartedIssue(raw: unknown): raw is Record<string, unknown> & {
  id: string;
  identifier: string;
  startedAt: string;
} {
  return (
    isRecord(raw) &&
    typeof raw.id === "string" &&
    typeof raw.identifier === "string" &&
    isRecord(raw.state) &&
    raw.state.type === "started" &&
    typeof raw.startedAt === "string" &&
    Number.isFinite(parseMs(raw.startedAt))
  );
}
