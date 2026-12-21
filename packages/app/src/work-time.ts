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
  if (minutes < 1) return "<1 min";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 24
    ? `${hours} h ${minutes % 60} min`
    : `${Math.floor(hours / 24)} d ${hours % 24} h`;
}

/** The host's clock may be ahead of the Hub's. */
const between = (fromMs: number, toMs: number) =>
  lasted(Math.max(0, toMs - fromMs));

function clock(sinceMs: number, now: number): HTMLElement {
  const text = h("span", "clock", between(sinceMs, now));
  text.dataset.since = String(sinceMs);
  return text;
}

/** Move every clock in `root` on to `now`. */
export function tick(root: HTMLElement, now: number): void {
  for (const each of root.querySelectorAll<HTMLElement>("[data-since]")) {
    const text = between(Number(each.dataset.since), now);
    if (each.textContent !== text) each.textContent = text;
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
    return { kind: "took", time: between(started, ended) };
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

/** What a line of the list says, or nothing where no agent took the work. */
export function lineTime(
  row: ViewerRowUpdate,
  now: number,
): HTMLElement | undefined {
  const say = (...text: Time[]) => h("small", "record-time", ...text);
  if (row.approvalAskedAtMs !== undefined)
    return say("Waiting ", clock(row.approvalAskedAtMs, now));
  const { kind, time } = agentTime(row, now);
  if (kind === "running") return say("Running ", time);
  if (kind === "took") return say("Took ", time);
  if (kind === "no-end") return say("End unknown");
  return hasAttempt(row) ? say("Start unknown") : undefined;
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
