/**
 * What the epic's comments say about a move: the record that an approved
 * move is being carried out, the key of the follow-up epic once it is filed,
 * and a retraction when the move was refused after the record was posted.
 * Every one is a comment carrying `<!-- plan-epic:move {…} -->` and the
 * move's token, the same on every run of that move.
 *
 * Only a comment the tracker verifies as written by the planner's own
 * credential or a repository writer counts (the adapter's `CommentFact.trusted`
 * fact, not a relationship label): anyone able to comment could otherwise post
 * a marker-shaped line that makes a rerun skip its record or adopt an issue the
 * move never filed.
 * Comment chronology comes strictly from the tracker adapter's `createdAt`
 * metadata, parsed as an instant, never from fields inside the marker JSON.
 * When conflicting markers tie at the same instant or lack a parseable
 * timestamp, the state is reported as `ambiguous` rather than guessed from
 * listing order (no cross-adapter comment id is guaranteed chronological).
 */

import { swallow } from "../../../../../../plugin/shared/errors.ts";
import { PLAN_EPIC_MOVE_RECORD_SHAPE } from "../../../../../../plugin/shared/records/marker-shapes.ts";
import { type Infer, matches } from "../../../../../../plugin/shared/shapes.ts";
import { parseMs } from "../../../../../../plugin/shared/time.ts";
import type { CommentFact } from "../../../../../../plugin/shared/tracker/port.ts";

/** What a validated move marker says: one closed event variant (record, destination or retraction). */
export type MoveMarker = Infer<typeof PLAN_EPIC_MOVE_RECORD_SHAPE>;

/** A validated move marker paired with its comment's parsed creation time from adapter metadata. */
export interface TimedMoveMarker {
  marker: MoveMarker;
  /** Epoch milliseconds from `CommentFact.createdAt`, or `null` when absent or unparseable. */
  atMs: number | null;
}

/** What the trusted record and retraction markers say about whether a move record stands. */
export type RecordState =
  | { kind: "absent" }
  | { kind: "retracted" }
  | { kind: "standing"; digest: string }
  | { kind: "ambiguous"; reason: string };

/** What the trusted destination markers say about which follow-up epic was filed. */
export type DestinationState =
  | { kind: "none" }
  | { kind: "destination"; destination: string }
  | { kind: "ambiguous"; reason: string };

const MARKER = /<!-- plan-epic:move (.+?) -->/s;

/** The marker as a comment's first line; `<` and `>` are escaped so a title can never close the comment early. */
export function markerLine(data: MoveMarker): string {
  const json = JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e");
  return `<!-- plan-epic:move ${json} -->`;
}

/** Whether the tracker verified the comment's author as a repository writer or the planner's own credential. */
export function trustedComment(c: CommentFact): boolean {
  return c.trusted === true && c.unverifiedAuthority !== true;
}

function markerOf(body: string): MoveMarker | null {
  const found = MARKER.exec(body);
  if (found === null) return null;
  let data: unknown;
  try {
    data = JSON.parse(found[1] as string);
  } catch (err) {
    swallow(err, "a marker that is not JSON is no record of a move");
    return null;
  }
  return matches(PLAN_EPIC_MOVE_RECORD_SHAPE, data) ? data : null;
}

function parsedCommentMs(createdAt: unknown): number | null {
  if (typeof createdAt !== "string") return null;
  const ms = parseMs(createdAt);
  return Number.isFinite(ms) ? ms : null;
}

/** The validated markers of one move that trusted comments carry, with chronology from adapter metadata only. */
export function movesMarkers(
  comments: readonly CommentFact[],
  token: string,
): TimedMoveMarker[] {
  return comments.filter(trustedComment).flatMap((c) => {
    const marker = markerOf(c.body);
    return marker === null || marker.token !== token
      ? []
      : [{ marker, atMs: parsedCommentMs(c.createdAt) }];
  });
}

function isStandingOrRetracted(
  m: MoveMarker,
): m is Exclude<MoveMarker, { destination: string }> {
  return "issue" in m || "retracted" in m;
}

function isDestination(
  m: MoveMarker,
): m is Extract<MoveMarker, { destination: string }> {
  return "destination" in m;
}

/**
 * Pick the newest distinct conclusion by parsed comment time. Returns `null`
 * for an empty set, the single consensus value when all entries agree, or
 * `{ ambiguous: true, values }` when conflicting entries tie or lack valid
 * timestamps.
 */
function newestConclusion(
  entries: readonly { key: string; atMs: number | null }[],
):
  | { kind: "empty" }
  | { kind: "one"; key: string }
  | { kind: "ambiguous"; values: string[]; reason: string } {
  if (entries.length === 0) return { kind: "empty" };
  const distinctAll = [...new Set(entries.map((e) => e.key))];
  if (distinctAll.length === 1)
    return { kind: "one", key: distinctAll[0] as string };
  if (entries.some((e) => e.atMs === null))
    return {
      kind: "ambiguous",
      values: distinctAll,
      reason: "conflicting move markers lack valid comment timestamps",
    };
  let maxMs = Number.NEGATIVE_INFINITY;
  for (const entry of entries)
    if ((entry.atMs as number) > maxMs) maxMs = entry.atMs as number;
  const tied = [
    ...new Set(entries.filter((e) => e.atMs === maxMs).map((e) => e.key)),
  ];
  if (tied.length === 1) return { kind: "one", key: tied[0] as string };
  return {
    kind: "ambiguous",
    values: tied,
    reason: "conflicting move markers share the same newest comment timestamp",
  };
}

/**
 * What the trusted record and retraction markers say. Conflicting markers at
 * the same newest instant (or missing valid timestamps) return `ambiguous`.
 */
export function recordState(markers: readonly TimedMoveMarker[]): RecordState {
  const entries = markers.flatMap((entry) => {
    if (!isStandingOrRetracted(entry.marker)) return [];
    const key =
      "retracted" in entry.marker
        ? "retracted"
        : `standing:${entry.marker.digest}`;
    return [{ key, atMs: entry.atMs }];
  });
  const chosen = newestConclusion(entries);
  if (chosen.kind === "empty") return { kind: "absent" };
  if (chosen.kind === "ambiguous")
    return { kind: "ambiguous", reason: chosen.reason };
  if (chosen.key === "retracted") return { kind: "retracted" };
  return { kind: "standing", digest: chosen.key.slice("standing:".length) };
}

/**
 * Whether the record stands unambiguously: the newest of the record and its
 * retractions is a record, and, when `digest` is given, it is the record of
 * that approval.
 */
export function recordStands(
  markers: readonly TimedMoveMarker[],
  digest?: string,
): boolean {
  const state = recordState(markers);
  return (
    state.kind === "standing" &&
    (digest === undefined || state.digest === digest)
  );
}

/** What the trusted destination markers say. Distinct destinations tied at the newest time return `ambiguous`. */
export function destinationState(
  markers: readonly TimedMoveMarker[],
): DestinationState {
  const entries = markers.flatMap((entry) =>
    isDestination(entry.marker)
      ? [{ key: entry.marker.destination, atMs: entry.atMs }]
      : [],
  );
  const chosen = newestConclusion(entries);
  if (chosen.kind === "empty") return { kind: "none" };
  if (chosen.kind === "ambiguous")
    return {
      kind: "ambiguous",
      reason: `${chosen.reason} (${chosen.values.join(", ")})`,
    };
  return { kind: "destination", destination: chosen.key };
}

/** The follow-up epic an earlier run recorded unambiguously, or `null`. */
export function recordedDestination(
  markers: readonly TimedMoveMarker[],
): string | null {
  const state = destinationState(markers);
  return state.kind === "destination" ? state.destination : null;
}
