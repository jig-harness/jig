/**
 * What the epic's comments say about a move: the record that an approved
 * move is being carried out, the key of the follow-up epic once it is filed,
 * and a retraction when the move was refused after the record was posted.
 * Every one is a comment carrying `<!-- plan-epic:move {…} -->` and the
 * move's token, the same on every run of that move.
 *
 * Only a comment the planner's own credential wrote, or a trusted author did,
 * counts: anyone able to comment could otherwise post a marker-shaped line
 * that makes a rerun skip its record or adopt an issue the move never filed.
 */

import { swallow } from "../../../../../../plugin/shared/errors.ts";
import { isTrustedTrackerAssociation } from "../../../shared/trusted-authors.ts";
import type { IssueComment } from "../../../../../../plugin/shared/tracker/port.ts";

/** What a marker says. `issue` marks the record, `destination` the filed follow-up epic, `retracted` a refused move. */
export interface MoveMarker {
  token: string;
  issue?: string;
  digest?: string;
  destination?: string;
  retracted?: true;
  /** When the comment was posted, so the newest marker wins whatever order the tracker lists them in. */
  at?: string;
}

const MARKER = /<!-- plan-epic:move (.+?) -->/s;

/** The marker as a comment's first line; `<` and `>` are escaped so a title can never close the comment early. */
export function markerLine(data: Record<string, unknown>): string {
  const json = JSON.stringify(data)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e");
  return `<!-- plan-epic:move ${json} -->`;
}

/** Whether the planner's own credential or a trusted author wrote the comment. */
export function trustedComment(c: IssueComment): boolean {
  return (
    c.self === true || isTrustedTrackerAssociation(c.authorAssociation ?? "")
  );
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
  return typeof data === "object" &&
    data !== null &&
    typeof (data as { token?: unknown }).token === "string"
    ? (data as MoveMarker)
    : null;
}

/** The markers of one move that trusted comments carry, each with its comment's time. */
export function movesMarkers(
  comments: readonly IssueComment[],
  token: string,
): MoveMarker[] {
  return comments.filter(trustedComment).flatMap((c) => {
    const marker = markerOf(c.body);
    return marker === null || marker.token !== token
      ? []
      : [
          {
            ...marker,
            ...(c.createdAt === undefined ? {} : { at: c.createdAt }),
          },
        ];
  });
}

/** The newest marker that matches, by its comment's time; listing order only breaks a tie. */
function newestMarker(
  markers: readonly MoveMarker[],
  of: (marker: MoveMarker) => boolean,
): MoveMarker | undefined {
  let newest: MoveMarker | undefined;
  for (const marker of markers) {
    if (!of(marker)) continue;
    if (
      newest === undefined ||
      (marker.at ?? "").localeCompare(newest.at ?? "") >= 0
    )
      newest = marker;
  }
  return newest;
}

/**
 * Whether the record stands: the newest of the record and its retractions is a
 * record, and, when `digest` is given, it is the record of that approval. A
 * move approved again under another digest records the approval it executes.
 */
export function recordStands(
  markers: readonly MoveMarker[],
  digest?: string,
): boolean {
  const last = newestMarker(
    markers,
    (m) => m.issue !== undefined || m.retracted === true,
  );
  return (
    last !== undefined &&
    last.retracted !== true &&
    (digest === undefined || last.digest === digest)
  );
}

/** The follow-up epic an earlier run recorded, the newest. */
export function recordedDestination(
  markers: readonly MoveMarker[],
): string | null {
  return (
    newestMarker(markers, (m) => m.destination !== undefined)?.destination ??
    null
  );
}
