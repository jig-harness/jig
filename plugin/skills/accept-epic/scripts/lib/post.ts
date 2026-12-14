/**
 * Post one acceptance verdict: re-read the epic, refuse a verdict its
 * reviewed snapshot no longer describes or its deterministic facts
 * contradict, post the report with its `epic-acceptance-meta` envelope and
 * last-line marker, and read it back as the newest valid verdict. Posting a
 * comment is the only write: nothing here closes the epic, moves a tail or
 * files an issue.
 */
import {
  type EpicVerdict,
  newestEpicAcceptance,
} from "../../../../shared/epic-closure.ts";
import { isRecord } from "../../../../shared/guards.ts";
import type { Writer } from "../../../../shared/records/writer-shape.ts";
import {
  type AcceptanceSnapshot,
  type AcceptanceTracker,
  formatVerdictComment,
  readAcceptance,
  type SnapshotOptions,
  staleSince,
  verdictConflicts,
} from "../../../do-item/scripts/lib/epic-acceptance.ts";
import { EpicSweepError } from "../../../do-item/scripts/lib/epic-sweep-plan.ts";
import type { Tracker } from "../../../do-item/scripts/lib/tracker/port.ts";

export type PostTracker = AcceptanceTracker & Pick<Tracker, "postComment">;

const VERDICTS: readonly EpicVerdict[] = [
  "ACCEPT",
  "ACCEPT-WITH-FOLLOWUPS",
  "REJECT",
];

/** The verdict a command line names, or `null` when it names none. */
export function parseVerdict(value: string): EpicVerdict | null {
  return VERDICTS.find((verdict) => verdict === value.trim()) ?? null;
}

export interface PostInput {
  verdict: EpicVerdict;
  report: string;
  /** The snapshot the session reviewed, as `snapshot` printed it. */
  reviewed: unknown;
  writer: Writer;
  at: string;
}

export interface Posted {
  epic: string;
  verdict: EpicVerdict;
  url: string | null;
  epicDescHash: string;
  childWatermark: string;
  baseHead: string;
}

type Reviewed = Pick<
  AcceptanceSnapshot,
  "epicDescHash" | "childWatermark" | "statusEntries"
> & { epic: { key: string } };

/** The reviewed snapshot, refused when it is not one `snapshot` printed for this epic. */
function reviewedSnapshot(raw: unknown, key: string): Reviewed {
  if (
    !isRecord(raw) ||
    raw.schema !== "epic-acceptance-snapshot/v1" ||
    !isRecord(raw.epic) ||
    typeof raw.epic.key !== "string" ||
    typeof raw.epicDescHash !== "string" ||
    typeof raw.childWatermark !== "string" ||
    !isRecord(raw.statusEntries)
  )
    throw new EpicSweepError(
      "--snapshot must be the JSON `accept-epic.ts snapshot` printed",
    );
  if (raw.epic.key !== key)
    throw new EpicSweepError(
      `the reviewed snapshot is of ${raw.epic.key}, not ${key}`,
    );
  return {
    epic: { key: raw.epic.key },
    epicDescHash: raw.epicDescHash,
    childWatermark: raw.childWatermark,
    statusEntries: {
      plan: (raw.statusEntries.plan ??
        null) as AcceptanceSnapshot["statusEntries"]["plan"],
      roadmap: (raw.statusEntries.roadmap ??
        null) as AcceptanceSnapshot["statusEntries"]["roadmap"],
    },
  };
}

/** Post the verdict and read it back; throws without posting on any refusal. */
export async function postVerdict(
  tracker: PostTracker,
  key: string,
  options: SnapshotOptions,
  input: PostInput,
): Promise<Posted> {
  const { snapshot } = await readAcceptance(tracker, key, options);
  const epic = snapshot.epic.key;
  const reviewed = reviewedSnapshot(input.reviewed, epic);
  const stale = staleSince(reviewed, snapshot);
  if (stale.length > 0)
    throw new EpicSweepError(
      `${epic} changed since the reviewed snapshot (${stale.join("; ")}): take a fresh snapshot and review again`,
    );
  if (["completed", "canceled", "duplicate"].includes(snapshot.epic.stateType))
    throw new EpicSweepError(`${epic} is already closed`);
  const conflicts = verdictConflicts(snapshot, input.verdict);
  if (conflicts.length > 0)
    throw new EpicSweepError(
      `${input.verdict} contradicts ${epic}'s deterministic facts: ${conflicts.join("; ")}`,
    );
  const body = formatVerdictComment(
    snapshot,
    input.verdict,
    input.report,
    input.writer,
    input.at,
  );
  await tracker.postComment(epic, body);
  const { comments } = await tracker.issueComments(epic);
  const reading = newestEpicAcceptance(comments, epic);
  if (
    reading.status !== "valid" ||
    reading.verdict !== input.verdict ||
    reading.comment.body.trim() !== body.trim()
  )
    throw new EpicSweepError(
      `the verdict was posted on ${epic} but does not read back as its newest valid verdict (${
        reading.status === "invalid" ? reading.reason : reading.status
      }): check this credential's write permission`,
    );
  return {
    epic,
    verdict: input.verdict,
    url: reading.comment.url ?? null,
    epicDescHash: snapshot.epicDescHash,
    childWatermark: snapshot.childWatermark,
    baseHead: snapshot.baseHead,
  };
}
