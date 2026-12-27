/**
 * Resume an interrupted `--settle-followups`. Each child it moves out carries
 * a comment naming the confirmation and the state the child had, so a repeat
 * of the same command can see the epic as the verdict did. The comment is
 * written before the move and so never proves it: the repeat goes on only
 * when the child itself stands as the confirmation leaves it
 * (`epic-sweep-tracker.ts`), whoever put it there. A child missing without
 * the comment stays missing, and the verdict no longer matches.
 */
import {
  type ChildDisposition,
  childWatermark,
  type EpicAcceptanceMetaPayload,
} from "../../../shared/epic-closure.ts";
import type {
  AcceptanceChild,
  AcceptanceRead,
  AcceptanceSnapshot,
} from "../../../shared/pickup/epic-acceptance.ts";
import { EpicSweepError } from "../../../shared/pickup/epic-sweep-plan.ts";
import type {
  Issue,
  Tracker,
} from "../../../../../../plugin/shared/tracker/port.ts";
import { moveNote } from "./epic-sweep-tracker.ts";

/** The buckets of children a settlement moves, with the disposition each records. */
const MOVED: readonly [
  "personTails" | "ordinaryTails" | "open",
  ChildDisposition,
][] = [
  ["personTails", "person-check"],
  ["ordinaryTails", "extractable-tail"],
  ["open", "incomplete"],
];

const OPEN_STATE_TYPES = ["triage", "backlog", "unstarted", "started"];

/** A child gone from the epic, in the state its move comment recorded, or `null`. */
async function movedChild(
  tracker: Pick<Tracker, "getIssue" | "issueComments">,
  epic: Issue,
  key: string,
  disposition: ChildDisposition,
  replyUrl: string,
  destination: Issue | null,
): Promise<AcceptanceChild | null> {
  const issue = await tracker.getIssue(key);
  if (issue === null) return null;
  const { comments } = await tracker.issueComments(key);
  const notes = new Map(
    OPEN_STATE_TYPES.map((stateType) => [
      moveNote({ epic, destination, settled: { replyUrl, stateType } }),
      stateType,
    ]),
  );
  const stateType = comments
    .filter((comment) => comment.trusted)
    .map((comment) => notes.get(comment.body.trim()))
    .findLast((type) => type !== undefined);
  return stateType === undefined
    ? null
    : {
        key,
        title: issue.title,
        stateType,
        stateName: issue.state.name,
        disposition,
        terminalAt: null,
      };
}

/**
 * The snapshot with the children this confirmation was moving out put
 * back, so an interrupted settlement is checked against its verdict and
 * finished; the snapshot itself when nothing was moved.
 */
export async function beforeOwnMoves(
  tracker: Pick<Tracker, "getIssue" | "issueComments" | "terminalTimestamps">,
  { epic, snapshot }: AcceptanceRead,
  recorded: EpicAcceptanceMetaPayload["children"],
  replyUrl: string,
  destinationFor: () => Promise<Issue | null>,
): Promise<AcceptanceSnapshot> {
  const present = new Set(snapshot.childDetail.map((child) => child.key));
  const children = { ...snapshot.children };
  const childDetail = [...snapshot.childDetail];
  for (const [bucket, disposition] of MOVED) {
    for (const key of recorded[bucket]) {
      if (present.has(key)) continue;
      const destination =
        bucket === "personTails" ? await destinationFor() : null;
      const child = await movedChild(
        tracker,
        epic,
        key,
        disposition,
        replyUrl,
        destination,
      );
      if (child === null) continue;
      childDetail.push(child);
      children[bucket] = [...children[bucket], key];
    }
  }
  if (childDetail.length === snapshot.childDetail.length) return snapshot;
  const watermark = childWatermark(childDetail, {
    terminalTimestampsAvailable: tracker.terminalTimestamps === true,
  });
  if (!watermark.ok) throw new EpicSweepError(watermark.failure.reason);
  return {
    ...snapshot,
    children,
    childDetail,
    childWatermark: watermark.value,
  };
}
