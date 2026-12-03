/**
 * The progress review's mechanical digest
 * ([design](../../../design/priorities-and-overview.md#progress-review-proposals-after-mechanical-facts)):
 * the facts a script gathers before any judgment reads them, each source
 * marked complete or partial with when it was read, and the input hash that
 * suppresses an unchanged review.
 *
 * An item's last movement is carried from the previous successful review
 * while its stage stays the same, and moves to now when the stage changed or
 * the item was not in that review; a launch for the item after it is
 * movement too. So "no movement for X" is never longer than what two
 * reviews in a row observed.
 *
 * The hash covers the priorities revision, the tracker snapshot, the ranking
 * output, the line's records (launches, needs), the outcome log's last row,
 * the items that have not moved for the no-movement threshold, and a time
 * bucket (`floor(now / no-movement threshold)`): an item crossing the
 * threshold changes the hash when it crosses, even when no item changed.
 */
import { hashOf } from "../../shared/priorities/hash.ts";
import type { SnapshotItem } from "../../shared/priorities/snapshot.ts";
import { isoFromMs, parseMs } from "../../shared/time.ts";
import type { ReviewPolicy } from "./progress-review-config.ts";

export const DIGEST_SCHEMA = "progress-review-digest/v1";

/** The sources a digest reads, each named so a missing one is said. */
const REVIEW_SOURCES = [
  "tracker",
  "priorities",
  "ranking",
  "launches",
  "outcome-log",
  "needs",
  "epics",
  "previous-review",
] as const;
export type ReviewSourceName = (typeof REVIEW_SOURCES)[number];

export interface ReviewSource {
  name: ReviewSourceName;
  /** Whether the source answered whole: a partial source supports no finding that something did not happen. */
  complete: boolean;
  /** When it was read; `null` when it was not read at all. */
  readAt: string | null;
  note?: string;
}

/** The epics in progress and the epics closed in the trailing 28 days, as one reading. */
export interface EpicsReading {
  inProgress: string[];
  closed28: string[];
  readAt: string;
  complete: boolean;
  /** Why a reading that failed is partial: the closed failure class of its call. */
  failure?: string;
}

/** One need the line holds open: what waits on a person, by cause. */
export interface DigestNeed {
  target: string;
  cause: string;
  since: string;
}

/** What a review carries forward about one item. */
export interface CarriedItem {
  stage: string;
  /** Since when the item has been in that stage. */
  sinceMs: number;
  /** Whether it waited (a start guard, hold or blocker) at that review. */
  waiting?: boolean;
  /** When a review first saw its latest planned wait over; absent when none ended. */
  movableSinceMs?: number;
}

/** What one earlier successful review left for the next: each item as it carried it. */
export interface PreviousReview {
  runId: string;
  inputHash: string;
  atMs: number;
  items: Record<string, CarriedItem>;
}

/** What the digest is built from: data the tick (or the priorities skill) already holds. */
export interface DigestInput {
  repo: string;
  nowMs: number;
  policy: ReviewPolicy;
  tracker: {
    items: SnapshotItem[];
    readAt: string;
    complete: boolean;
    /**
     * What the items were read from: every open issue of the repository, or
     * the pickup queue and its ancestors, which proves no Urgent set.
     */
    population: "repository" | "pickups";
  };
  priorities: { revision: number | null; complete: boolean; readAt: string };
  ranking: {
    inputHash: string | null;
    readAt: string | null;
    objectives?: Record<string, string | null>;
  };
  launches: {
    complete: boolean;
    readAt: string;
    /** Each item's newest launch, as an ISO moment. */
    lastByItem: Record<string, string>;
  };
  outcomeLog: { complete: boolean; readAt: string; lastSeq: number | null };
  needs: { complete: boolean; readAt: string; rows: DigestNeed[] };
  /** `null` where the epics were not read. */
  epics: EpicsReading | null;
  previous: PreviousReview | null;
}

/** One tracker item as the review reads it. */
export interface DigestItem {
  key: string;
  title: string;
  priority: 1 | 2 | 3 | 4 | null;
  /** The tracker state, or `unknown`. */
  stage: string;
  isEpic: boolean;
  parent: string | null;
  objective: string | null;
  /** Why it waits (a start guard, hold or blocker); `null` when it could move now. */
  waiting: string | null;
  /** Its last movement: a stage change or a launch, as epoch milliseconds. */
  movedMs: number;
  /** Since when it could have moved: its last movement, or the end of a later planned wait. */
  movableMs: number;
}

/** Every known Urgent issue, or that the reading was incomplete. */
export interface UrgentReading {
  /** Whether the snapshot proves the set: the whole repository read and every item's priority read. */
  complete: boolean;
  issues: Array<{
    key: string;
    title: string;
    stage: string;
    lastMovement: string;
    waiting: string | null;
  }>;
}

export interface ReviewDigest {
  schema: typeof DIGEST_SCHEMA;
  repo: string;
  readAt: string;
  policy: ReviewPolicy;
  /** The input hash of the ranking the snapshot came from; `null` when there was none. */
  ranking: string | null;
  sources: ReviewSource[];
  items: DigestItem[];
  urgent: UrgentReading;
  epics: EpicsReading | null;
  capacity: { ready: string[]; waiting: Array<{ key: string; why: string }> };
  needs: DigestNeed[];
  previous: { runId: string; inputHash: string; at: string } | null;
}

/** Build the digest from what the caller read. */
export function buildDigest(input: DigestInput): ReviewDigest {
  const items = input.tracker.items.map((i) => digestItem(i, input));
  const urgentComplete =
    input.tracker.complete &&
    input.tracker.population === "repository" &&
    input.tracker.items.every((i) => !i.gaps.includes("priority"));
  return {
    schema: DIGEST_SCHEMA,
    repo: input.repo,
    readAt: isoFromMs(input.nowMs),
    policy: input.policy,
    ranking: input.ranking.inputHash,
    sources: sourcesOf(input),
    items,
    urgent: {
      complete: urgentComplete,
      issues: items
        .filter((i) => i.priority === 1)
        .map((i) => ({
          key: i.key,
          title: i.title,
          stage: i.stage,
          lastMovement: isoFromMs(i.movedMs),
          waiting: i.waiting,
        })),
    },
    epics: input.epics,
    capacity: {
      ready: items
        .filter((i) => i.stage === "ready" && i.waiting === null)
        .map((i) => i.key),
      waiting: items.flatMap((i) =>
        i.waiting === null ? [] : [{ key: i.key, why: i.waiting }],
      ),
    },
    needs: input.needs.rows,
    previous:
      input.previous === null
        ? null
        : {
            runId: input.previous.runId,
            inputHash: input.previous.inputHash,
            at: isoFromMs(input.previous.atMs),
          },
  };
}

function digestItem(item: SnapshotItem, input: DigestInput): DigestItem {
  const stage = item.state ?? "unknown";
  const before = input.previous?.items[item.key];
  const stageSince =
    before !== undefined && before.stage === stage
      ? before.sinceMs
      : input.nowMs;
  const movedMs = movedSince(
    stageSince,
    input.launches.lastByItem[item.key],
    input.nowMs,
  );
  return {
    key: item.key,
    title: item.title,
    priority: item.priority,
    stage,
    isEpic: item.isEpic,
    parent: item.parent,
    objective: input.ranking.objectives?.[item.key] ?? null,
    waiting: item.excluded,
    movedMs,
    movableMs: Math.max(
      movedMs,
      waitEndedMs(before, item.excluded, input.nowMs) ?? 0,
    ),
  };
}

/** The item's last movement: its stage's start, or a later launch for it. */
function movedSince(
  stageSince: number,
  launched: string | undefined,
  nowMs: number,
): number {
  const launchedMs = launched === undefined ? Number.NaN : parseMs(launched);
  return Number.isNaN(launchedMs)
    ? stageSince
    : Math.max(stageSince, Math.min(launchedMs, nowMs));
}

/** When the item's latest planned wait was first seen over: now for one that just ended. */
function waitEndedMs(
  before: CarriedItem | undefined,
  waiting: string | null,
  nowMs: number,
): number | undefined {
  if (before?.waiting === true && waiting === null) return nowMs;
  return before?.movableSinceMs;
}

function sourcesOf(input: DigestInput): ReviewSource[] {
  return [
    {
      name: "tracker",
      complete: input.tracker.complete,
      readAt: input.tracker.readAt,
      ...(input.tracker.population === "repository"
        ? {}
        : {
            note: "read from the pickup queue and its ancestors: an Urgent issue outside it is not read",
          }),
    },
    {
      name: "priorities",
      complete: input.priorities.complete,
      readAt: input.priorities.readAt,
    },
    {
      name: "ranking",
      complete: input.ranking.inputHash !== null,
      readAt: input.ranking.readAt,
    },
    {
      name: "launches",
      complete: input.launches.complete,
      readAt: input.launches.readAt,
    },
    {
      name: "outcome-log",
      complete: input.outcomeLog.complete,
      readAt: input.outcomeLog.readAt,
    },
    {
      name: "needs",
      complete: input.needs.complete,
      readAt: input.needs.readAt,
    },
    input.epics === null
      ? {
          name: "epics",
          complete: false,
          readAt: null,
          note: "the epics in progress and closed in the trailing 28 days were not read",
        }
      : {
          name: "epics",
          complete: input.epics.complete,
          readAt: input.epics.readAt,
          ...(input.epics.failure === undefined
            ? {}
            : { note: `the epics reading failed: ${input.epics.failure}` }),
        },
    input.previous === null
      ? {
          name: "previous-review",
          complete: false,
          readAt: null,
          note: "no earlier successful review: movement is observed from now",
        }
      : {
          name: "previous-review",
          complete: true,
          readAt: isoFromMs(input.previous.atMs),
        },
  ];
}

/** Whether every named source read whole. */
export function sourcesComplete(
  digest: ReviewDigest,
  names: readonly ReviewSourceName[],
): boolean {
  return names.every(
    (n) => digest.sources.find((s) => s.name === n)?.complete === true,
  );
}

/** The time bucket the hash carries: it advances each time the no-movement threshold is crossed. */
function timeBucket(nowMs: number, policy: ReviewPolicy): number {
  return Math.floor(nowMs / policy.noMovementMs);
}

/**
 * The review's input hash. Read times are left out, so a reading that found
 * the same facts hashes the same; the time bucket is in, so a crossed
 * no-movement threshold is a new input.
 */
export function inputHash(input: DigestInput): string {
  return hashOf({
    schema: DIGEST_SCHEMA,
    repo: input.repo,
    policy: input.policy,
    bucket: timeBucket(input.nowMs, input.policy),
    stalled: stalledKeys(input),
    priorities: [input.priorities.revision, input.priorities.complete],
    tracker: {
      complete: input.tracker.complete,
      population: input.tracker.population,
      // An Urgent issue's title is in the report, so renaming one is a new input.
      items: input.tracker.items
        .map((i) => (i.priority === 1 ? i : { ...i, title: undefined }))
        .sort((a, b) => byCodeUnit(a.key, b.key)),
    },
    ranking: input.ranking.inputHash,
    launches: [input.launches.complete, input.launches.lastByItem],
    outcomeLog: [input.outcomeLog.complete, input.outcomeLog.lastSeq],
    needs: [input.needs.complete, input.needs.rows],
    epics: input.epics === null ? null : { ...input.epics, readAt: undefined },
  });
}

/**
 * The items that could move and have not for the no-movement threshold,
 * from the movement the previous review carried: an item crossing the
 * threshold changes the hash when it crosses, not at the next bucket.
 */
function stalledKeys(input: DigestInput): string[] {
  return input.tracker.items
    .map((i) => digestItem(i, input))
    .filter(
      (i) =>
        i.waiting === null &&
        input.nowMs - i.movableMs >= input.policy.noMovementMs,
    )
    .map((i) => i.key)
    .sort(byCodeUnit);
}

/** The order of two strings by code unit: the same on every host, whatever its locale. */
export function byCodeUnit(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** What the next review carries forward from this one: each item's stage and wait, and since when. */
export function carriedItems(
  digest: ReviewDigest,
  previous: PreviousReview | null,
  nowMs: number,
): PreviousReview["items"] {
  const out: PreviousReview["items"] = {};
  for (const i of digest.items) {
    const before = previous?.items[i.key];
    const ended = waitEndedMs(before, i.waiting, nowMs);
    out[i.key] = {
      stage: i.stage,
      sinceMs:
        before !== undefined && before.stage === i.stage
          ? before.sinceMs
          : nowMs,
      waiting: i.waiting !== null,
      ...(ended === undefined ? {} : { movableSinceMs: ended }),
    };
  }
  return out;
}
