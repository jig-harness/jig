/**
 * How far back a tick looks for merges that want a follow-up: the 7-day
 * look-back. Every host, with a hub or without, lists the pull requests
 * merged since the later of the follow-up stage's start (`followupSince`)
 * and `CLOSED_WORK_MS` before now, the hub's closed-work retention, so the
 * hub's copy of the recent merges always covers what a host asks it for.
 *
 * A merge this host has seen and still owes a follow-up stays in view past
 * the look-back: every merge a tick planned other than done (wanted and
 * not started yet, held by capacity, an account or a condition, running,
 * failed, waiting, parked or held by a person, unreadable) is kept in the
 * owed list, under `followup:owed:<repository>` in the dispatch state's
 * kept reads, with its merge time; the next tick lists it beside the
 * window's merges and reads its markers on the forge. A merge leaves the
 * list once a tick plans it done and this host owes no answer on its
 * marker (`owesAnswer`), or once it leaves the repository's label scope
 * (under `only_labeled`), when the tick no longer reads it. So only a merge
 * no tick of this host saw within its first 7 days gets no follow-up.
 *
 * A tick that finds no list (the first after an upgrade, or after the state
 * was lost) or cannot read it looks back to the stage's start, and keeps the
 * list from what it plans then. A list that does not read, or does not save,
 * is warned of: while saves keep failing, a merge not in the saved list
 * leaves view once it is 7 days old.
 */
import { CLOSED_WORK_MS } from "../../shared/closed-work.ts";
import { failureFields } from "../../shared/errors.ts";
import { isRecord } from "../../shared/guards.ts";
import { log } from "../../shared/log.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import { pickupReads } from "./pickup-reads.ts";
import type { MarkedPr, MergedPr, RepoReport } from "./types.ts";

/** The merges one tick looks at. */
export interface FollowupWindow {
  /** Where the window starts: merges since then are in it. */
  start: string;
  /** The merges this host still owes a follow-up from before `start`, with their merge times. */
  owed: ReadonlyMap<number, string>;
  /** Where a listing that holds the window and the owed merges starts. */
  listFrom: string;
}

interface OwedList {
  v: 1;
  /** Each owed merge's merge time, by pull request number. */
  merges: Record<string, string>;
}

const keyOf = (slug: string) => `followup:owed:${slug}`;

function owedList(value: unknown): OwedList | null {
  if (!isRecord(value) || value.v !== 1 || !isRecord(value.merges)) return null;
  for (const [pr, at] of Object.entries(value.merges))
    if (
      !/^[1-9]\d*$/.test(pr) ||
      typeof at !== "string" ||
      !Number.isFinite(parseMs(at))
    )
      return null;
  return value as unknown as OwedList;
}

/** The list kept for `slug`; null when none is, and, with a warning, when it does not read. */
function readOwed(
  slug: string,
  store: Pick<typeof pickupReads, "read">,
): OwedList | null {
  try {
    const kept = store.read<unknown>(keyOf(slug));
    if (kept === null) return null;
    const list = owedList(kept);
    if (list === null)
      log.warn("the owed follow-up list does not read", { repository: slug });
    return list;
  } catch (error) {
    log.warn("the owed follow-up list does not read", {
      repository: slug,
      ...failureFields(error),
    });
    return null;
  }
}

/**
 * The window of `slug`'s tick at `nowMs`, its follow-up stage started at
 * `since`: from the later of `since` and the look-back's start, with the
 * owed merges from before it; from `since` alone while no owed list reads.
 */
export function followupWindow(
  slug: string,
  since: string,
  nowMs: number,
  store: Pick<typeof pickupReads, "read"> = pickupReads,
): FollowupWindow {
  const kept = readOwed(slug, store);
  if (kept === null) return { start: since, owed: new Map(), listFrom: since };
  const sinceMs = parseMs(since);
  const startMs = Math.max(sinceMs, nowMs - CLOSED_WORK_MS);
  const start = startMs === sinceMs ? since : isoFromMs(startMs);
  const owed = new Map<number, string>();
  let earliest = startMs;
  for (const [pr, at] of Object.entries(kept.merges)) {
    const mergedMs = parseMs(at);
    // In the window anyway, or before the stage's start a person set.
    if (mergedMs >= startMs || mergedMs < sinceMs) continue;
    owed.set(Number(pr), at);
    earliest = Math.min(earliest, mergedMs);
  }
  return {
    start,
    owed,
    listFrom: earliest === startMs ? start : isoFromMs(earliest),
  };
}

/** Whether `pr` is one the window looks at: merged since its start, or owed from before it. */
export function inWindow(
  window: FollowupWindow,
  pr: Pick<MergedPr, "number" | "mergedAt">,
): boolean {
  return (
    parseMs(pr.mergedAt) >= parseMs(window.start) || window.owed.has(pr.number)
  );
}

/**
 * Whether this host still owes an answer on a merge it planned done: one of
 * its trusted markers is a tick's claim with no answer yet, which this
 * host's settle writes from its outcome record (`shared-launches.ts`), or
 * its markers do not read. Until that answer is on the marker, another host
 * reads the claim as unanswered, so the merge stays in view and its answer
 * is written. A marker that already carries an answer (done, or a failed
 * one an earlier settle wrote) is never answered again, so a merge whose
 * markers all carry one owes nothing more.
 */
function owesAnswer(pr: MarkedPr): boolean {
  if ("unreadable" in pr.markers) return true;
  return pr.markers.some(
    (marker) =>
      marker.trusted &&
      (marker.run.kind === "unreadable" ||
        (marker.run.kind === "tick" && marker.run.outcome === undefined)),
  );
}

/**
 * Keep the merges of `slug` a tick planned other than done as its owed
 * list: `merged` the merges it read whole, `quiet` its report's quiet rows,
 * where a done follow-up is `followup-done`. A merge planned done stays owed
 * while this host still owes the answer on its marker (`owesAnswer`).
 */
export function keepOwedFollowups(
  slug: string,
  merged: readonly MarkedPr[],
  quiet: RepoReport["quiet"],
  store: Pick<typeof pickupReads, "keep"> = pickupReads,
): void {
  const done = new Set(
    quiet.filter((q) => q.class === "followup-done").map((q) => q.target),
  );
  const merges: Record<string, string> = {};
  for (const pr of merged)
    if (!done.has(`PR #${pr.number}`) || owesAnswer(pr))
      merges[String(pr.number)] = pr.mergedAt;
  try {
    store.keep(keyOf(slug), { v: 1, merges } satisfies OwedList);
  } catch (error) {
    log.warn("the owed follow-up list was not saved", {
      repository: slug,
      ...failureFields(error),
    });
  }
}
