// Scope: what the dashboard says while a failure has paused the Hub. The Hub
// can store no Inbox item then, so it says this with the refusal of every read.
import type { ErrorEnvelope } from "@jig/protocol/contract";
import { utcText } from "./wall-time.ts";

/** What the Hub says of its pause. A person has something to do about each one
 * but `nothing`. */
export interface HubPause {
  readonly sinceMs?: number;
  readonly cause?: string;
  readonly needs: "nothing" | "room" | "repair" | "restart";
}

const NEEDS = ["nothing", "room", "repair"] as const;

/** Undefined when the Hub does not say what ends its pause, as an earlier
 * release. Details that this page cannot read do not say that it goes on by
 * itself, so a person is asked to look. */
export function pauseOf({
  code,
  details,
}: ErrorEnvelope["payload"]): HubPause | undefined {
  if (code !== "recovery-paused" || !details) return undefined;
  const { pausedSinceMs, pausedBy, pauseNeeds } = details;
  return {
    ...(typeof pausedSinceMs === "number" && { sinceMs: pausedSinceMs }),
    ...(typeof pausedBy === "string" && { cause: pausedBy }),
    needs: NEEDS.find((known) => known === pauseNeeds) ?? "restart",
  };
}

/** The pause, when a person has to do something about it. */
export const forPerson = (pause: HubPause | undefined) =>
  pause?.needs === "nothing" ? undefined : pause;

export function pauseText({ sinceMs, cause, needs }: HubPause): string {
  if (needs === "nothing")
    return "Jig is recovering. Trying again automatically.";
  const paused =
    sinceMs === undefined
      ? "Jig is paused and starts no work."
      : `Jig has been paused since ${utcText(sinceMs).slice(0, 16).replace("T", " ")} UTC and starts no work.`;
  if (needs === "room")
    return `${paused} The disk of its database or its recovery log is full. Free space there. Jig then goes on by itself.`;
  const because = cause ? ` (${cause})` : "";
  return needs === "repair"
    ? `${paused} For more than an hour it could not use its database or its recovery log${because}. Whoever runs Jig has to read its log and repair that. Jig then goes on by itself.`
    : `${paused} It cannot prove that it can go on safely${because}, so it does not go on by itself. Whoever runs Jig has to read its log and restart it.`;
}
