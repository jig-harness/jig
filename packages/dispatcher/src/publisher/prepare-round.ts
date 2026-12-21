// Scope: prepare a repair round and check its comparison before publication.
import {
  combineFiles,
  ownFiles,
  previewOf,
  protectedPaths,
} from "./dashboard-preview.ts";
import type { githubForge } from "./forge.ts";
import {
  BASE_MOVED,
  type ChangedFile,
  type gitRepository,
  MOVED as BRANCH_MOVED,
} from "./git.ts";
import { PublicationProblem, Unanswered } from "./problem.ts";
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

type Git = ReturnType<typeof gitRepository>;
type Forge = ReturnType<typeof githubForge>;
type Round = NonNullable<PublicationClaim["round"]>;
/** Runs what fetches into the repository's copy and reads what it fetched,
 * while no other attempt fetches into it. */
type Alone = <T>(run: () => Promise<T>) => Promise<T>;

const COMPARISON_BASE_MOVED =
  "The pull request's base moved after the result was prepared";

/** A fixed subject, because the agent writes none for a round. */
const roundTitle = (
  { attempt, round }: PublicationClaim,
  isReview: boolean,
  baseBranch: string,
) =>
  round?.merges
    ? `Merge ${baseBranch} into #${round.prNumber} (round ${attempt})`
    : `${isReview ? "Answer the review" : "Repair the failed checks"} of #${round?.prNumber} (round ${attempt})`;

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

async function roundParents(
  { forge, git, alone }: { forge: Forge; git: Git; alone: Alone },
  claim: PublicationClaim,
  { branch, prNumber, merges }: Round,
  dashboard: boolean,
) {
  requireOwnBranch(branch);
  const defaultBranch = await forge.defaultBranch();
  const baseBranch = claim.baseBranch ?? defaultBranch;
  if (branch === baseBranch || branch === defaultBranch)
    throw new PublicationProblem(
      "person",
      "The round's branch is a base branch",
    );
  if (!dashboard && (merges || claim.baseBranch !== undefined))
    await forge.requireBase(prNumber, branch, baseBranch);
  await alone(async () => {
    if (merges) await git.prepare(baseBranch, merges, BASE_MOVED);
    await git.prepare(branch, claim.baseSha, BRANCH_MOVED);
  });
  return baseBranch;
}

async function comparisonPolicy(
  { forge, git, alone }: { forge: Forge; git: Git; alone: Alone },
  expected: {
    prNumber: number;
    branch: string;
    headSha: string;
    baseSha: string;
    baseBranch: string | undefined;
  },
) {
  const reference = await forge.roundComparison(expected.prNumber);
  if (
    reference.headSha !== expected.headSha ||
    reference.branch !== expected.branch
  )
    throw new PublicationProblem("failed", BRANCH_MOVED);
  if (
    reference.baseSha !== expected.baseSha ||
    (expected.baseBranch !== undefined &&
      reference.baseBranch !== expected.baseBranch)
  )
    throw new PublicationProblem("failed", COMPARISON_BASE_MOVED);
  const config = await alone(async () => {
    await git.prepare(
      reference.baseBranch,
      expected.baseSha,
      COMPARISON_BASE_MOVED,
    );
    return await git.publicationPolicy(expected.baseSha);
  });
  return { baseBranch: reference.baseBranch, config };
}

/** A conflict preview names the paths edited by the agent and also shows the
 * changes that Git took from its second parent. */
async function previewFiles(
  git: Git,
  head: string,
  { sha, files }: { sha: string; files: readonly ChangedFile[] },
  merges: string | undefined,
) {
  if (!merges) return { files };
  return {
    files: combineFiles(files, await git.publicationFiles(head, sha)),
    conflict: {
      outside: files
        .filter(({ merge }) => merge === "outside")
        .map(({ path }) => path)
        .sort(),
      files: files
        .filter(({ merge }) => merge === "conflict")
        .map(({ path, side }) => ({ path, ...(side ? { side } : {}) })),
    },
  };
}

export async function prepareRound(
  { claim, proposal, files }: PublishRequest,
  round: Round,
  publication: Publication,
  {
    forge,
    git,
    alone,
    settings,
    now,
  }: {
    readonly forge: Forge;
    readonly git: Git;
    readonly alone: Alone;
    readonly settings: PublisherSettings;
    readonly now: () => number;
  },
): Promise<Prepared> {
  const { prNumber, branch, merges } = round;
  const comparisonBaseSha = merges ?? round.comparisonBaseSha;
  const { repo, baseSha, workId, attempt } = claim;
  const { patch, replies } = readRound(claim, proposal, files);
  const patchDigest = patchDigestOf(proposal);
  const hasComparison = settings.approval && !!comparisonBaseSha;
  const dashboard = settings.dashboardApproval === true && hasComparison;
  const baseBranch = await roundParents(
    { forge, git, alone },
    claim,
    round,
    hasComparison,
  );
  const preparedAtMs = now();
  const title = roundTitle(claim, "threadOutcomes" in proposal, baseBranch);
  const seconds = Math.floor(preparedAtMs / 1_000);
  const merge = merges ? { merges } : {};
  const made = patch
    ? await git.commit({ baseSha, patch, title, seconds, ...merge })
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
    body: merges ? proposal.summary : "",
    files: made.files,
    round: {
      prNumber,
      replies: repliesOf(
        claim,
        replies,
        settings.resolveThreads.includes(repo),
      ),
      ...merge,
    },
    preparedAtMs,
  };
  if (!hasComparison) return publication.prepare(content);
  const policy = await comparisonPolicy(
    { forge, git, alone },
    {
      prNumber,
      branch,
      headSha: baseSha,
      baseSha: comparisonBaseSha,
      baseBranch: merges ? baseBranch : claim.baseBranch,
    },
  );
  const fileReview = await previewFiles(git, baseSha, made, merges);
  const own = await ownFiles(git, content, merges);
  const protectedFiles = protectedPaths(own, policy.config).sort();
  const guarded = {
    ...content,
    baseBranch: policy.baseBranch,
    protectedFiles,
    round: {
      ...content.round,
      comparisonBaseSha,
      ...(merges
        ? {
            comparisonFiles: fileReview.files.map(({ path }) => path).sort(),
          }
        : {}),
    },
  };
  if (!dashboard || protectedFiles.length === 0)
    return publication.prepare(guarded);
  const preview = previewOf(
    { ...guarded, files: fileReview.files },
    policy.config,
    undefined,
    {
      prNumber,
      headSha: baseSha,
      baseSha: comparisonBaseSha,
      baseBranch: policy.baseBranch,
      ...(content.patchDigest ? { patchDigest: content.patchDigest } : {}),
      replies: content.round.replies.map(({ mark: _mark, ...reply }) => reply),
      ...(fileReview.conflict ? { conflict: fileReview.conflict } : {}),
    },
    own,
  );
  return publication.prepare({ ...guarded, ...(preview ? { preview } : {}) });
}

export const comparisonMoved = (reason: string | undefined) =>
  reason === BRANCH_MOVED ||
  reason === BASE_MOVED ||
  reason === COMPARISON_BASE_MOVED;

function comparisonOf(prepared: Prepared) {
  const preview = prepared.preview?.round;
  if (preview) return preview;
  const { round } = prepared;
  return round?.comparisonBaseSha
    ? {
        prNumber: round.prNumber,
        baseSha: round.comparisonBaseSha,
        baseBranch: prepared.baseBranch,
      }
    : undefined;
}

export async function requireRoundComparison(
  prepared: Prepared,
  headSha: string,
  { forge, git }: { forge: Forge; git: Git },
) {
  const round = comparisonOf(prepared);
  if (!round)
    throw new PublicationProblem(
      "person",
      "The dashboard approval has no round comparison",
    );
  const current = await forge.roundComparison(round.prNumber);
  if (current.branch !== prepared.branch || current.headSha !== headSha)
    throw new PublicationProblem("failed", BRANCH_MOVED);
  if (
    current.baseSha !== round.baseSha ||
    current.baseBranch !== round.baseBranch
  )
    throw new PublicationProblem("failed", COMPARISON_BASE_MOVED);
  if (
    prepared.round?.merges &&
    (await git.head(round.baseBranch)) !== round.baseSha
  )
    throw new PublicationProblem("failed", BASE_MOVED);
}

/** The reservation can wait for the Hub. Compare again before writing. */
export async function roundWriteRefusal(
  prepared: Prepared,
  headSha: string,
  services: { forge: Forge; git: Git },
) {
  try {
    await requireRoundComparison(prepared, headSha, services);
  } catch (error) {
    if (!(error instanceof PublicationProblem || error instanceof Unanswered))
      throw error;
    return error.message;
  }
  return undefined;
}
