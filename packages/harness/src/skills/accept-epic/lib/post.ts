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
} from "../../../shared/epic-closure.ts";
import {
  type Infer,
  matches,
  s,
} from "../../../../../../plugin/shared/shapes.ts";
import type { Writer } from "../../../../../../plugin/shared/records/writer-shape.ts";
import {
  type AcceptanceTracker,
  formatVerdictComment,
  readAcceptance,
  type SnapshotOptions,
  staleSince,
  verdictConflicts,
} from "../../../shared/pickup/epic-acceptance.ts";
import {
  proposalsDefect,
  reportProposals,
} from "../../../shared/pickup/epic-proposals.ts";
import { EpicSweepError } from "../../../shared/pickup/epic-sweep-plan.ts";
import type { Tracker } from "../../../../../../plugin/shared/tracker/port.ts";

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

const ENTRY = s.nullable(
  s.object({ path: s.string(), heading: s.string(), present: s.boolean() }),
);

/** The fields of a printed snapshot a verdict is checked against. */
const REVIEWED_SHAPE = s.object({
  schema: s.enum(["epic-acceptance-snapshot/v1"]),
  epic: s.object({ key: s.string() }),
  epicDescHash: s.string(),
  childWatermark: s.string(),
  statusEntries: s.object({ plan: ENTRY, roadmap: ENTRY }),
});

type Reviewed = Infer<typeof REVIEWED_SHAPE>;

/** The reviewed snapshot, refused when it is not one `snapshot` printed for this epic. */
function reviewedSnapshot(raw: unknown, key: string): Reviewed {
  if (!matches(REVIEWED_SHAPE, raw))
    throw new EpicSweepError(
      "--snapshot must be the JSON `accept-epic.ts snapshot` printed",
    );
  if (raw.epic.key !== key)
    throw new EpicSweepError(
      `the reviewed snapshot is of ${raw.epic.key}, not ${key}`,
    );
  return raw;
}

/**
 * Closing on the verdict asks a person to file or decline every proposal by
 * its title, so each one needs a title, and a clean `ACCEPT` has none.
 */
function refuseProposals(verdict: EpicVerdict, report: string): void {
  if (verdict === "REJECT") return;
  const proposals = reportProposals(report);
  if (verdict === "ACCEPT") {
    if (proposals.titles.length + proposals.unnamed.length > 0)
      throw new EpicSweepError(
        "the report proposes work that is left: record ACCEPT-WITH-FOLLOWUPS",
      );
    return;
  }
  const defect = proposalsDefect(proposals);
  if (defect !== null)
    throw new EpicSweepError(
      `the report does not account for what is left: ${defect}. Write each proposal as \`1. **<title>**: …\` under "Proposed bugs" or "Proposed follow-ups", or a "Nothing proposed" heading`,
    );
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
  refuseProposals(input.verdict, input.report);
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
  // A tracker may convert the body on its way in and out (Jira's document
  // format), so the read-back is matched by the record it carries, whose
  // `at` this run wrote, rather than by the text.
  if (
    reading.status !== "valid" ||
    reading.verdict !== input.verdict ||
    reading.envelope.at !== input.at ||
    reading.meta.childWatermark !== snapshot.childWatermark ||
    reading.meta.epicDescHash !== snapshot.epicDescHash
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
