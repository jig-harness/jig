// Scope: what the dashboard says while a failure has paused the Hub. The Hub
// can store no Inbox item then, so it says this with the refusal of every read.
import type { ErrorEnvelope } from "@jig/protocol/contract";
import { utcText } from "./wall-time.ts";

/** A pause that a person has to do something about. */
export interface HubPause {
  readonly sinceMs?: number;
  readonly cause?: string;
  readonly needs: "room" | "restart";
}

/** Undefined while the Hub goes on by itself. Details that this page cannot
 * read do not say that it does, so a person is asked to look. */
export function pauseOf({
  code,
  details,
}: ErrorEnvelope["payload"]): HubPause | undefined {
  if (code !== "recovery-paused" || !details) return undefined;
  const { pausedSinceMs, pausedBy, pauseNeeds } = details;
  if (pauseNeeds === "nothing") return undefined;
  return {
    ...(typeof pausedSinceMs === "number" && { sinceMs: pausedSinceMs }),
    ...(typeof pausedBy === "string" && { cause: pausedBy }),
    needs: pauseNeeds === "room" ? "room" : "restart",
  };
}

export function pauseText({ sinceMs, cause, needs }: HubPause): string {
  const paused =
    sinceMs === undefined
      ? "Jig is paused and starts no work."
      : `Jig has been paused since ${utcText(sinceMs).slice(0, 16).replace("T", " ")} UTC and starts no work.`;
  return needs === "room"
    ? `${paused} The disk of its database or its recovery log is full. Free space there. Jig then goes on by itself.`
    : `${paused} It cannot prove that it can go on safely${cause ? ` (${cause})` : ""}, so it does not go on by itself. Whoever runs Jig has to read its log and restart it.`;
}
