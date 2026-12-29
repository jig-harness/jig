// Scope: prepare a repair round and check its comparison before publication.
import { matchedHoldLabel, parseHoldLabels } from "@jig/protocol/hold-labels";
import {
  combineFiles,
  ownFiles,
  previewOf,
  protectedPaths,
} from "./dashboard-preview.ts";
import type { githubForge } from "./forge.ts";
import {
  BASE_MOVED,
  BASE_REWRITTEN,
  type ChangedFile,
  type gitRepository,
  MOVED as BRANCH_MOVED,
  NO_CONFLICT,
} from "./git.ts";
import { person, PublicationProblem, Unanswered } from "./problem.ts";
import {
  digestOf,
  patchDigestOf,
  type PublicationClaim,
  readRound,
} from "./proposal.ts";
import type {
  Prepared,
  PreparedReply,
  PreparedRound,
  Publication,
} from "./publications.ts";
import type { PublishRequest } from "./publish.ts";
import type { PublisherSettings } from "./settings.ts";
import { requireOwnBranch } from "./threads.ts";

type Git = ReturnType<typeof gitRepository>;
type Forge = ReturnType<typeof githubForge>;
type Round = NonNullable<PublicationClaim["round"]>;
/** Runs what fetches into the repository's copy and reads what it fetched,
 * while no other attempt fetches into it. */
type Alone = <T>(run: () => Promise<T>) => Promise<T>;

const RETARGETED = "The pull request was retargeted to a different base branch";
const HOLDS_INVALID = "The base branch's hold labels are invalid";
const HOLDS_UNREADABLE = "The base branch's hold labels could not be read";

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
  { branch, prNumber, merges, takenOver }: Round,
  hasComparison: boolean,
) {
  if (!takenOver) requireOwnBranch(branch);
  const defaultBranch = await forge.defaultBranch();
  const baseBranch = claim.baseBranch ?? defaultBranch;
  if (branch === baseBranch || branch === defaultBranch)
    throw person("round-branch-is-base");
  if (!hasComparison && claim.baseBranch !== undefined)
    await forge.requireBase(prNumber, branch, baseBranch);
  await alone(async () => {
    await git.prepare(branch, claim.baseSha, BRANCH_MOVED);
    if (merges) await git.roundBaseTip(baseBranch, merges);
  });
  return baseBranch;
}

async function comparisonTip(
  forge: Forge,
  git: Git,
  expected: {
    prNumber: number;
    branch: string;
    headSha: string;
    baseSha: string;
    baseBranch: string;
    merges?: string | undefined;
  },
  signal?: AbortSignal,
  exactBase = false,
) {
  const reference = await forge.roundComparison(expected.prNumber, signal);
  if (reference.branch !== expected.branch)
    throw new PublicationProblem("failed", BRANCH_MOVED);
  if (reference.headSha !== expected.headSha) {
    // GitHub shows a push on its pull request a moment after the branch has it.
    if ((await git.head(expected.branch, signal)) === expected.headSha)
      throw new Unanswered("GitHub has yet to show the branch's commit");
    throw new PublicationProblem("failed", BRANCH_MOVED);
  }
  if (reference.baseBranch !== expected.baseBranch)
    throw new PublicationProblem("failed", RETARGETED);
  const exact = exactBase ? expected.merges : undefined;
  if (exact && (await git.head(expected.baseBranch, signal)) !== exact)
    throw new PublicationProblem("failed", BASE_MOVED);
  // Fetch the exact base too: the policy read below needs its commit in the
  // publisher's copy, which an earlier attempt may not have fetched.
  if (exact) await git.prepare(expected.baseBranch, exact, BASE_MOVED);
  const tip =
    exact ??
    (await git.roundBaseTip(
      expected.baseBranch,
      expected.merges ?? expected.baseSha,
    ));
  // A hold label, or a hold rule the base gained, can reach GitHub before the
  // Hub observes it: read both at their source before any write of the round.
  const policy = await git.readPublicationPolicy(tip);
  if (policy.status === "unreadable")
    throw new PublicationProblem("failed", HOLDS_UNREADABLE);
  const holds = parseHoldLabels(policy.status === "ok" ? policy.text : null);
  if (!holds) throw new PublicationProblem("failed", HOLDS_INVALID);
  const held = matchedHoldLabel(reference.labels, holds);
  if (held)
    throw new PublicationProblem(
      "failed",
      `The pull request carries the hold label ${held}`,
    );
  return tip;
}

/** Re-read the conflict's pull request and exact base before starting its worker. */
export async function checkConflictOffer(
  { baseSha, baseBranch, round }: PublicationClaim,
  { forge, git }: { forge: Forge; git: Git },
  signal: AbortSignal,
) {
  if (!round?.merges) return;
  await comparisonTip(
    forge,
    git,
    {
      prNumber: round.prNumber,
      branch: round.branch,
      headSha: baseSha,
      baseSha: round.merges,
      baseBranch: baseBranch ?? (await forge.defaultBranch(signal)),
      merges: round.merges,
    },
    signal,
    true,
  );
  const conflicts = await git
    .hasConflict(round.branch, baseSha, round.merges, signal)
    .catch((error: Error) => {
      if (error.message === BRANCH_MOVED) throw error;
      // A look without an answer says nothing, so the round starts.
      return true;
    });
  if (!conflicts) throw new PublicationProblem("failed", NO_CONFLICT);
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

/** Even a host publishing without approval must stop for protections added
 * while its agent ran. */
async function roundProtection(
  git: Git,
  content: Omit<Prepared, "id" | "version"> & { round: PreparedRound },
  files: readonly ChangedFile[],
  config: string | undefined,
  originalBase: string | undefined,
) {
  const protectedFiles = protectedPaths(files, config).sort();
  if (!originalBase || protectedFiles.length === 0)
    return { ...content, protectedFiles };
  const earlier = new Set(
    protectedPaths(files, await git.publicationPolicy(originalBase)),
  );
  return {
    ...content,
    protectedFiles,
    round: {
      ...content.round,
      ...(protectedFiles.some((path) => !earlier.has(path))
        ? { protectionChanged: true as const }
        : {}),
    },
  };
}

/** What the dashboard shows of a round that waits for the owner. */
function roundPreview(
  prepared: Omit<Prepared, "id" | "version"> & { round: PreparedRound },
  { files, conflict }: Awaited<ReturnType<typeof previewFiles>>,
  protectedFiles: readonly string[],
  comparisonBaseSha: string,
) {
  const { baseSha, baseBranch, patchDigest, round } = prepared;
  return previewOf(
    { ...prepared, files },
    undefined,
    undefined,
    {
      prNumber: round.prNumber,
      headSha: baseSha,
      baseSha: comparisonBaseSha,
      baseBranch,
      ...(patchDigest ? { patchDigest } : {}),
      replies: round.replies.map(({ mark: _mark, ...reply }) => reply),
      ...(conflict ? { conflict } : {}),
    },
    protectedFiles,
  );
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
  const dashboard = settings.dashboardApproval === true && settings.approval;
  const baseBranch = await roundParents(
    { forge, git, alone },
    claim,
    round,
    comparisonBaseSha !== undefined,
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
      ...(comparisonBaseSha ? { comparisonBaseSha } : {}),
    },
    preparedAtMs,
  };
  if (!comparisonBaseSha) return publication.prepare(content);
  const tip = await comparisonTip(forge, git, {
    prNumber,
    branch,
    headSha: baseSha,
    baseSha: comparisonBaseSha,
    baseBranch,
    merges,
  });
  const config = await git.publicationPolicy(tip);
  const fileReview = await previewFiles(git, baseSha, made, merges);
  const own = await ownFiles(git, content, merges);
  const guarded = await roundProtection(
    git,
    {
      ...content,
      round: {
        ...content.round,
        ...(merges
          ? { comparisonFiles: fileReview.files.map(({ path }) => path).sort() }
          : {}),
      },
    },
    own,
    config,
    settings.approval || tip === comparisonBaseSha
      ? undefined
      : comparisonBaseSha,
  );
  if (!dashboard || guarded.protectedFiles.length === 0)
    return publication.prepare(guarded);
  const preview = roundPreview(
    guarded,
    fileReview,
    guarded.protectedFiles,
    comparisonBaseSha,
  );
  return publication.prepare({ ...guarded, ...(preview ? { preview } : {}) });
}

/** The push check stops before writing. Ask again for the same commit with
 * the updated set of paths, keeping the round's original comparison. */
export async function reprepareRound(
  publication: Publication,
  { id: _id, version: _version, preview: previous, ...content }: Prepared,
  round: PreparedRound,
  protectedFiles: readonly string[],
  git: Git,
  dashboardApproval: boolean | undefined,
) {
  const next = {
    ...content,
    round: { ...round, protectionChanged: true as const },
    protectedFiles,
  };
  const comparisonBaseSha =
    round.comparisonBaseSha ?? previous?.round?.baseSha ?? round.merges;
  if (!dashboardApproval || !comparisonBaseSha)
    return publication.prepare(next);
  const review = await previewFiles(
    git,
    next.baseSha,
    { sha: next.commit, files: next.files },
    round.merges,
  );
  const preview = roundPreview(next, review, protectedFiles, comparisonBaseSha);
  return publication.prepare({ ...next, ...(preview ? { preview } : {}) });
}

export const comparisonMoved = (reason: string | undefined) =>
  reason === BRANCH_MOVED ||
  reason === BASE_MOVED ||
  reason === RETARGETED ||
  reason === BASE_REWRITTEN;

export async function requireRoundComparison(
  prepared: Prepared,
  headSha: string,
  { forge, git }: { forge: Forge; git: Git },
  comparisonBaseSha = prepared.round?.comparisonBaseSha ??
    prepared.preview?.round?.baseSha,
) {
  if (!prepared.round || !comparisonBaseSha) return undefined;
  return await comparisonTip(forge, git, {
    prNumber: prepared.round.prNumber,
    branch: prepared.branch,
    headSha,
    baseSha: comparisonBaseSha,
    baseBranch: prepared.baseBranch,
    merges: prepared.round.merges,
  });
}

export class RoundProtectionChanged extends Error {
  readonly paths: readonly string[];
  constructor(paths: readonly string[]) {
    super("The base branch now protects another file changed by the round");
    this.paths = paths;
  }
}

export async function requireRoundPush(
  prepared: Prepared,
  services: { forge: Forge; git: Git },
  comparisonBaseSha: string | undefined,
) {
  const tip = await requireRoundComparison(
    prepared,
    prepared.baseSha,
    services,
    comparisonBaseSha,
  );
  const previous = prepared.protectedFiles ?? prepared.preview?.protectedFiles;
  if (!tip || !previous) return;
  const own = await ownFiles(services.git, prepared, prepared.round?.merges);
  const paths = protectedPaths(own, await services.git.publicationPolicy(tip));
  const covered = new Set(previous);
  if (paths.some((path) => !covered.has(path)))
    throw new RoundProtectionChanged(
      [...new Set([...covered, ...paths])].sort(),
    );
}
