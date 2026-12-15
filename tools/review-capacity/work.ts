/**
 * What the line finished and what cleared without a person, over a window:
 * the pull requests merged (the measure of completed work the comparison
 * divides by), the delegated merges, serialized holds, drives, follow-ups,
 * steward runs and pickups that ran on their own, and how soon waits got
 * their first actionable feedback from a person. Waiting for checks happens
 * inside drives, which the log times as a whole, so it has no figure of its
 * own here.
 */
import {
  type ClosedBy,
  type Episode,
  type Interval,
  workKey,
} from "./episodes.ts";
import { type Spread, spread } from "./measures.ts";
import type { TimedRow } from "./rows.ts";

export interface Effort {
  count: number;
  ms: number;
}

export interface WorkDone {
  /** Pull requests merged inside the window, delegated merges included. */
  merged: number;
  delegatedMerges: number;
  /** Serialized holds that ended: one pull request waiting behind another in a shared area. */
  holds: Effort;
  drives: Effort;
  followups: Effort;
  steward: Effort;
  pickups: Effort;
}

export interface Feedback {
  /** Parks a person answered, from parked to answered. */
  parkAnswers: Spread;
  /** Parks decided provisionally, without a person. */
  parkProvisional: number;
  /** Parks whose thread was already resolved on the forge. */
  parkResolvedOnForge: number;
  /** Parks gone with no receipt. */
  parkRemoved: number;
  /** Review needs a person settled, from opened to settled. */
  personSettled: Spread;
  /** Ready pull requests merged, from ready to merged. */
  merges: Spread;
  /** Of the review waits that ended in the window, the share whose end the log names as a person's act or a merge; `null` when none ended. */
  recordedShare: number | null;
}

const MERGED: ReadonlySet<ClosedBy> = new Set(["merged", "delegated merge"]);
const PERSON: ReadonlySet<ClosedBy> = new Set(["person", ...MERGED]);
const DRIVE_STAGES: ReadonlySet<string> = new Set(["rearm", "takeover"]);

const within = (ms: number | null, window: Interval) =>
  ms !== null && ms >= window.fromMs && ms < window.toMs;

function effort(rows: readonly TimedRow[], stages: readonly string[]): Effort {
  const runs = rows.filter(
    (r) => r.kind === "ended" && stages.includes(r.stage),
  );
  return {
    count: runs.length,
    ms: runs.reduce(
      (sum, r) => sum + (r.kind === "ended" ? (r.durationMs ?? 0) : 0),
      0,
    ),
  };
}

function events(rows: readonly TimedRow[], name: string): TimedRow[] {
  return rows.filter((r) => r.kind === "event" && r.event === name);
}

const lived = (rows: readonly TimedRow[]) =>
  rows.map((r) => (r.kind === "event" ? (r.durationMs ?? 0) : 0));

/** What finished in `window`, from a queue's ready waits (every family) and its rows. */
export function workDone(
  ready: readonly Episode[],
  rows: readonly TimedRow[],
  window: Interval,
): WorkDone {
  const inWindow = rows.filter((r) => within(r.ms, window));
  const merges = ready.filter(
    (e) =>
      e.closedBy !== null &&
      MERGED.has(e.closedBy) &&
      within(e.closeMs, window),
  );
  // A drive that stopped because the pull request merged leaves an ended row of class `merged`, with no follow-up.
  const driveMerges = inWindow.filter(
    (r) =>
      r.kind === "ended" && DRIVE_STAGES.has(r.stage) && r.class === "merged",
  );
  const holds = events(inWindow, "hold-ended");
  return {
    merged: new Set([...merges, ...driveMerges].map(workKey)).size,
    delegatedMerges: merges.filter((e) => e.closedBy === "delegated merge")
      .length,
    holds: { count: holds.length, ms: lived(holds).reduce((a, b) => a + b, 0) },
    drives: effort(inWindow, ["rearm", "takeover"]),
    followups: effort(inWindow, ["followup"]),
    steward: effort(inWindow, ["steward"]),
    pickups: effort(inWindow, ["pickup"]),
  };
}

/** How soon review waits in `window` got a person's first actionable feedback. */
export function feedback(
  counted: readonly Episode[],
  rows: readonly TimedRow[],
  window: Interval,
): Feedback {
  const inWindow = rows.filter((r) => within(r.ms, window));
  const ended = counted.filter(
    (e) => e.unseen !== true && within(e.closeMs, window),
  );
  const by = (kinds: ReadonlySet<ClosedBy>, source: Episode["source"]) =>
    ended
      .filter(
        (e) =>
          e.source === source && e.closedBy !== null && kinds.has(e.closedBy),
      )
      .map((e) => (e.closeMs as number) - e.openMs);
  const recorded = ended.filter(
    (e) => e.closedBy !== null && PERSON.has(e.closedBy),
  );
  return {
    parkAnswers: spread(lived(events(inWindow, "park-answered"))),
    parkProvisional: events(inWindow, "park-provisional").length,
    parkResolvedOnForge: events(inWindow, "park-resolved-thread").length,
    parkRemoved: events(inWindow, "park-removed").length,
    personSettled: spread(by(new Set(["person"]), "need")),
    merges: spread(by(MERGED, "ready")),
    recordedShare: ended.length === 0 ? null : recorded.length / ended.length,
  };
}
