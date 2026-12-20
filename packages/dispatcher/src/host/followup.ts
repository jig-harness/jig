// Scope: what the follow-up of a merge starts from: the merged pull request,
// the issue it was opened for with its latest comments, and what an earlier try
// already filed. The host reads it with its own gh, and a worker sees it only
// in the attempt's snapshot, as data that other people wrote.
import { issueOfBranch } from "@jig/protocol/attempt-branch";
import { followupKey } from "../publisher/marks.ts";
import { clip, CUT, type Issue, readIssue } from "./issue.ts";
import { ProgramFailed, runTool } from "./process.ts";
import type { Offer } from "./slot.ts";
import type { Evidence } from "./workspace.ts";

export type FollowupTarget = Extract<
  Offer["target"],
  { targetKind: "followup" }
>;
type Comment = NonNullable<Issue["comments"]>[number];
type Json = Readonly<Record<string, unknown>>;

/** The skill a worker follows. */
export const FOLLOWUP_PROCEDURE = "followup";

const TITLE_LIMIT = 256;
const BODY_LIMIT = 32_768;
const COMMENT_LIMIT = 8_192;
/** The latest comments that a snapshot holds, one of them for what was filed. */
const COMMENTS = 49;

const object = (value: unknown): Json =>
  typeof value === "object" && value !== null ? (value as Json) : {};
const list = (value: unknown): readonly Json[] =>
  Array.isArray(value) ? value.map(object) : [];
const text = (value: unknown) => (typeof value === "string" ? value : "");

function commentOf({ user, body, created_at: at }: Json): Comment {
  return {
    author: clip(text(object(user).login) || "ghost", 128),
    body: clip(text(body).trim(), COMMENT_LIMIT, CUT) || "(no text)",
    createdAtMs: Temporal.Instant.from(text(at)).epochMilliseconds,
  };
}

/** What the follow-up works from, or an error that says why it cannot start. */
export async function readMerge(
  gh: string,
  repo: string,
  { prNumber, mergeSha, owedArms }: FollowupTarget,
  limits: { readonly signal: AbortSignal; readonly timeoutMs: number },
): Promise<Evidence> {
  const read = async (path: string): Promise<unknown> =>
    JSON.parse(
      await runTool(
        gh,
        ["api", "--method", "GET", `repos/${repo}/${path}`],
        limits,
      ),
    );
  const pull = object(await read(`pulls/${prNumber}`));
  const { head, base, merged, merge_commit_sha: merge, title, body } = pull;
  const { ref, sha: headSha } = object(head);
  const branch = text(ref);
  const itemId = issueOfBranch(branch);
  if (merged !== true || merge !== mergeSha || !itemId)
    throw new ProgramFailed("The forge does not show the merge of the offer");
  const { issue, comments: counted } = await readIssue(
    gh,
    repo,
    itemId,
    limits,
  );
  const mergedAt = Temporal.Instant.from(text(pull.merged_at));
  const page = Math.max(1, Math.ceil(counted / COMMENTS));
  const comments = list(
    await read(`issues/${itemId}/comments?per_page=${COMMENTS}&page=${page}`),
  ).map(commentOf);
  const key = followupKey(repo, prNumber, mergeSha);
  const filed = list(
    await read(
      `issues?state=all&sort=created&direction=desc&per_page=100&since=${mergedAt}`,
    ),
  )
    .filter((one) => text(one.body).includes(key))
    .map((one) => `- #${Number(one.number)} ${text(one.title)}`);
  return {
    pr: {
      prNumber,
      branch,
      headSha: text(headSha),
      baseSha: text(object(base).sha),
      mergeSha,
      mergeableState: "unknown",
      title: clip(text(title), TITLE_LIMIT),
      body: clip(text(body), BODY_LIMIT, CUT),
    },
    tracker: {
      ...issue,
      comments: [
        ...comments,
        ...(filed.length
          ? [
              {
                author: "jig",
                body: clip(
                  `An earlier follow-up of this merge already filed:\n${filed.join("\n")}`,
                  COMMENT_LIMIT,
                  CUT,
                ),
                createdAtMs: mergedAt.epochMilliseconds,
              },
            ]
          : []),
      ],
    },
    followup: { mergeSha, owedArms },
  };
}
