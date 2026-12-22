// Scope: how long work runs, waits for approval or took, by the times the Hub
// sent. A clock that runs is written anew in its place, so that nothing around
// it moves.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { h } from "./dom.ts";

const MINUTE = 60_000;

/** Whole minutes below a day. The minutes stay on a full hour, so that a clock
 * keeps its width. */
function lasted(ms: number): string {
  const minutes = Math.floor(ms / MINUTE);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24
    ? `${hours}h ${minutes % 60}m`
    : `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

/** The host's clock may be ahead of the Hub's. */
const between = (fromMs: number, toMs: number) =>
  lasted(Math.max(0, toMs - fromMs));

const units = { m: "minute", h: "hour", d: "day" };

function spokenTime(text: string): string {
  if (text === "—") return "Unknown";
  if (text === "<1m") return "less than 1 minute";
  return text.replace(
    /(\d+)([mhd])/g,
    (_, count, unit: keyof typeof units) =>
      `${count} ${units[unit]}${count === "1" ? "" : "s"}`,
  );
}

export function readableTime(text: string, style = ""): HTMLElement {
  const compact = h("span", "", text);
  compact.setAttribute("aria-hidden", "true");
  return h("span", style, compact, h("span", "sr-only", spokenTime(text)));
}

export function clock(sinceMs: number, now: number): HTMLElement {
  const text = readableTime(between(sinceMs, now), "clock");
  text.dataset.since = String(sinceMs);
  return text;
}

/** Move every clock in `root` on to `now`. */
export function tick(root: HTMLElement, now: number): void {
  for (const each of root.querySelectorAll<HTMLElement>("[data-since]")) {
    const text = between(Number(each.dataset.since), now);
    const compact = each.firstElementChild;
    const spoken = each.lastElementChild;
    if (compact && spoken && compact.textContent !== text) {
      compact.textContent = text;
      spoken.textContent = spokenTime(text);
    }
  }
}

type Time = string | HTMLElement;

/** The agent's own time: running, over, or unknown at one end. */
function agentTime(
  row: ViewerRowUpdate,
  now: number,
): { kind: "running" | "took" | "no-start" | "no-end"; time: Time } {
  const { agentStartedAtMs: started, agentEndedAtMs: ended } = row;
  if (started === undefined) return { kind: "no-start", time: "Unknown" };
  if (ended !== undefined)
    return { kind: "took", time: readableTime(between(started, ended)) };
  return row.state === "running"
    ? { kind: "running", time: clock(started, now) }
    : { kind: "no-end", time: "Unknown" };
}

/** The dispatcher link is only shown when the viewer may see the opening run. */
function hasAttempt(row: ViewerRowUpdate): boolean {
  return (
    !!row.hostId ||
    (row.hostId === null &&
      (row.linkedIssues?.some(
        ({ linkSource }) => linkSource === "dispatcher",
      ) ??
        false))
  );
}

/** How long the work has waited for approval, for the list to say under its
 * state. */
export const waitingTime = (
  { approvalAskedAtMs: asked }: ViewerRowUpdate,
  now: number,
): HTMLElement | undefined =>
  asked === undefined ? undefined : clock(asked, now);

/** How long an agent works on it or took, where both ends are known. */
export function elapsed(row: ViewerRowUpdate, now: number): Time | undefined {
  const { kind, time } = agentTime(row, now);
  return kind === "running" || kind === "took" ? time : undefined;
}

export interface TimeFact {
  readonly name: string;
  readonly time: Time;
  readonly note: string;
}

const NOTES = {
  running: ["Time since pickup", "Since an agent started on it."],
  took: ["Time taken", "From the agent's start to its end."],
  "no-start": [
    "Time since pickup",
    "The Hub has no proof of when an agent started on it.",
  ],
  "no-end": [
    "Time taken",
    "An agent started on it. The Hub has no proof of when it ended.",
  ],
} as const;

/** What the details say of it. */
export function timeFacts(row: ViewerRowUpdate, now: number): TimeFact[] {
  const facts: TimeFact[] = [];
  if (row.approvalAskedAtMs !== undefined)
    facts.push({
      name: "Waiting for approval",
      time: clock(row.approvalAskedAtMs, now),
      note: "Since the host asked for approval of the result.",
    });
  if (hasAttempt(row) || row.agentStartedAtMs !== undefined) {
    const { kind, time } = agentTime(row, now);
    const [name, note] = NOTES[kind];
    facts.push({ name, time, note });
  }
  return facts;
}
