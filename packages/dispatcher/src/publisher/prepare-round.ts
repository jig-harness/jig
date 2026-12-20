// Scope: prepare the exact commit, replies and review material of a repair round.
import { previewOf } from "./dashboard-preview.ts";
import type { githubForge } from "./forge.ts";
import { type gitRepository, MOVED as BRANCH_MOVED } from "./git.ts";
import { PublicationProblem } from "./problem.ts";
import {
  digestOf,
  patchDigestOf,
  type PublicationClaim,
  readRound,
} from "./proposal.ts";
import type { Prepared, PreparedReply, Publication } from "./publications.ts";
import type { PublishRequest } from "./publish.ts";
import type { PublisherSettings } from "./settings.ts";
import { requireOwnBranch } from "./threads.ts";

export const COMPARISON_BASE_MOVED =
  "The pull request's base moved after the result was prepared";

/** A fixed subject, because the agent writes none for a round. */
const roundTitle = ({ attempt, round }: PublicationClaim, isReview: boolean) =>
  `${isReview ? "Answer the review" : "Repair the failed checks"} of #${round?.prNumber} (round ${attempt})`;

/** The replies of a round as they will be posted. */
function repliesOf(
  { workId, attempt }: PublicationClaim,
  replies: ReturnType<typeof readRound>["replies"],
  mayResolve: boolean,
): PreparedReply[] {
  return replies.map(({ threadId, threadRevision, body, resolve }) => {
    const name = digestOf(JSON.stringify([workId, attempt, threadId]));
    const mark = `<!-- jig:reply ${name.slice(-32)} -->`;
    return {
      threadId,
      threadRevision,
      body: `${body}\n\n${mark}`,
      mark,
      resolve: mayResolve && resolve === true,
    };
  });
}

export async function prepareRound(
  { claim, proposal, files }: PublishRequest,
  {
    prNumber,
    branch,
    comparisonBaseSha,
  }: NonNullable<PublicationClaim["round"]>,
  publication: Publication,
  {
    forge,
    git,
    settings,
    now,
  }: {
    readonly forge: ReturnType<typeof githubForge>;
    readonly git: ReturnType<typeof gitRepository>;
    readonly settings: PublisherSettings;
    readonly now: () => number;
  },
): Promise<Prepared> {
  const { repo, baseSha, workId, attempt } = claim;
  const { patch, replies } = readRound(claim, proposal, files);
  const patchDigest = patchDigestOf(proposal);
  requireOwnBranch(branch);
  const baseBranch = await forge.defaultBranch();
  if (branch === baseBranch)
    throw new PublicationProblem(
      "person",
      "The round's branch is the default branch",
    );
  await git.prepare(branch, baseSha, true);
  const preparedAtMs = now();
  const title = roundTitle(claim, "threadOutcomes" in proposal);
  const seconds = Math.floor(preparedAtMs / 1_000);
  const made = patch
    ? await git.commit({ baseSha, patch, title, seconds })
    : { sha: baseSha, files: [] };
  const content = {
    workId,
    attempt,
    repo,
    forge: settings.forge,
    baseBranch,
    baseSha,
    branch,
    commit: made.sha,
    ...(patchDigest ? { patchDigest } : {}),
    title,
    body: "",
    files: made.files,
    round: {
      prNumber,
      replies: repliesOf(
        claim,
        replies,
        settings.resolveThreads.includes(repo),
      ),
    },
    preparedAtMs,
  };
  if (!settings.dashboardApproval || !settings.approval || !comparisonBaseSha)
    return publication.prepare(content);
  const reference = await forge.roundComparison(prNumber);
  if (reference.headSha !== baseSha || reference.branch !== branch)
    throw new PublicationProblem("failed", BRANCH_MOVED);
  if (reference.baseSha !== comparisonBaseSha)
    throw new PublicationProblem("failed", COMPARISON_BASE_MOVED);
  try {
    await git.prepare(reference.baseBranch, comparisonBaseSha, true);
  } catch (error) {
    if (error instanceof PublicationProblem && error.ends === "failed")
      throw new PublicationProblem("failed", COMPARISON_BASE_MOVED);
    throw error;
  }
  const preview = previewOf(
    content,
    await git.publicationPolicy(comparisonBaseSha),
    await git.publicationDiff(baseSha, made.sha),
    {
      prNumber,
      headSha: baseSha,
      baseSha: comparisonBaseSha,
      baseBranch: reference.baseBranch,
      ...(content.patchDigest ? { patchDigest: content.patchDigest } : {}),
      replies: content.round.replies.map(({ mark: _mark, ...reply }) => reply),
    },
  );
  return publication.prepare({ ...content, ...(preview ? { preview } : {}) });
}
