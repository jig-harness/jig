// Scope: what the dashboard says while a failure has paused the Hub. The Hub
// can store no Inbox item then, so it says this with the refusal of every read.
import type { ErrorEnvelope } from "@jig/protocol/contract";
import { utcText } from "./wall-time.ts";

/** A pause that a person has to do something about. */
export interface HubPause {
  readonly sinceMs: number;
  readonly cause: string;
  readonly needs: "room" | "restart";
}

export function pauseOf({
  code,
  details,
}: ErrorEnvelope["payload"]): HubPause | undefined {
  if (code !== "recovery-paused" || !details) return undefined;
  const { pausedSinceMs, pausedBy, pauseNeeds } = details;
  return typeof pausedSinceMs === "number" &&
    typeof pausedBy === "string" &&
    (pauseNeeds === "room" || pauseNeeds === "restart")
    ? { sinceMs: pausedSinceMs, cause: pausedBy, needs: pauseNeeds }
    : undefined;
}

export function pauseText({ sinceMs, cause, needs }: HubPause): string {
  const began = utcText(sinceMs).slice(0, 16).replace("T", " ");
  const since = `Jig has been paused since ${began} UTC and starts no work.`;
  return needs === "room"
    ? `${since} The disk of its database or its recovery log is full. Free space there. Jig then goes on by itself.`
    : `${since} It cannot prove that its database and its recovery log agree (${cause}), so it does not go on by itself. Whoever runs Jig has to read its log and restart it.`;
}
