// Scope: the file in which the agent leaves its proposal. The agent names
// only what it decided: the files it wrote, its outcomes and a summary.
// Digests, sizes and every identity (work, attempt, revision, commit, page)
// are the harness's to add, so an agent cannot claim them.
import { malformedHandIn, refuse, type Outcome, ok } from "./refusal.ts";
import {
  closed,
  flag,
  listOf,
  literal,
  oneOf,
  parseJson,
  text,
  whole,
  type Read,
} from "./shape.ts";

export const RESULT_SCHEMA = "jig-worker-result/v1";
/** The result's name in the output directory. */
export const RESULT_FILE = "jig-result.json";
export const RESULT_BYTES = 256 * 1024;

const ARTIFACT_KINDS = [
  "patch",
  "pr-draft",
  "review-reply",
  "followup-verdict",
  "tracker-update",
  "evidence",
  "log-summary",
  "steward-record",
] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

const subject = text(/^[A-Za-z0-9._:/-]{1,128}$/);
const words = (most: number) =>
  text(new RegExp(String.raw`^[^\0]{1,${most}}$`, "u"));

/** What an agent may say when it makes no proposal. */
const DECLINES = [
  "stale-revision",
  "effect-forbidden",
  "outside-scope",
  "dependency-unavailable",
] as const;

const RESULT = closed(
  { schema: literal(RESULT_SCHEMA) },
  {
    refused: closed({ code: oneOf(DECLINES), reason: words(512) }),
    summary: words(1024),
    artifacts: listOf(
      closed({
        artifactId: text(/^[A-Za-z0-9._-]{1,128}$/),
        kind: oneOf(ARTIFACT_KINDS),
        relativePath: text(/^(?!.*\.\.)[A-Za-z0-9._/-]{1,256}$/),
      }),
      1,
      32,
    ),
    proposedBranch: words(255),
    checksPassed: flag,
    unrelatedChecks: listOf(text(/^[^\0]{1,128}$/u), 0, 64),
    threadOutcomes: listOf(
      closed({
        threadId: subject,
        threadRevision: whole(1),
        disposition: oneOf([
          "fixed",
          "replied",
          "deferred",
          "needs-human",
          "rejected",
        ]),
      }),
      0,
      200,
    ),
    summaryOutcomes: listOf(
      closed({
        sourceKind: oneOf(["review-body", "summary-comment"]),
        sourceId: subject,
        sourceRevision: whole(1),
        findingId: subject,
        disposition: oneOf(["fixed", "deferred", "needs-human"]),
      }),
      0,
      200,
    ),
  },
);

export type AgentResult = Read<typeof RESULT>;
export type ResultField = Exclude<
  keyof AgentResult,
  "schema" | "refused" | "summary" | "artifacts"
>;
export type ListedArtifact = NonNullable<AgentResult["artifacts"]>[number];

/** A result that proposes something: everything its kind of work reports, and nothing else. */
export type Proposal = AgentResult & {
  readonly summary: string;
  readonly artifacts: readonly ListedArtifact[];
};

const unusable = (problem: string) =>
  malformedHandIn(`the agent's result ${problem}`);

export const resultEnvelope = (body: string) =>
  parseJson(body, RESULT, "result");

export function parseResult(
  body: string,
  fields: readonly ResultField[],
): Outcome<Proposal> {
  const parsed = resultEnvelope(body);
  if (!parsed.ok) return unusable(`is not valid at ${parsed.at}`);
  const { schema: _, refused, summary, artifacts, ...own } = parsed.value;
  if (refused !== undefined)
    return Object.keys(parsed.value).length === 2
      ? refuse(refused.code, refused.reason)
      : unusable("both refuses and proposes");
  if (summary === undefined || artifacts === undefined)
    return unusable("has no summary or no artifacts");
  const given = Object.keys(own).sort();
  return given.join() === [...fields].sort().join()
    ? ok({ ...parsed.value, summary, artifacts })
    : unusable(
        `must report exactly: ${[...fields].sort().join(", ") || "nothing more"}`,
      );
}
