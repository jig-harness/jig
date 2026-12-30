// Scope: what an attempt hands the publisher: the claim it worked under and
// the files its harness measured. The agent is not trusted, so every byte is
// checked against the digest the harness reported before it is used.
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import type {
  CiProposedReply,
  ConflictProposedReply,
  FollowupProposedReply,
  PickupProposedReply,
  ReviewProposedReply,
} from "@jig/protocol/contract";
import {
  isFollowupVerdict,
  isPrDraft,
  isReviewReply,
  isTrackerUpdate,
} from "@jig/protocol/worker-files";
import { PublicationProblem } from "./problem.ts";

export type Proposal = (
  | PickupProposedReply
  | ConflictProposedReply
  | ReviewProposedReply
  | CiProposedReply
  | FollowupProposedReply
)["payload"];

/** The open pull request that a repair round belongs to. */
export interface RoundClaim {
  readonly prNumber: number;
  readonly branch: string;
  readonly comparisonBaseSha?: string;
  /** The commit of the base branch that a conflict round merges into it. */
  readonly merges?: string;
  /** An owner handed it over, so its branch has the name its author gave it. */
  readonly takenOver?: true;
}

/** What the hub granted, as this host recorded it. */
export interface PublicationClaim {
  readonly workId: string;
  readonly attempt: number;
  readonly leaseId: string;
  readonly evidenceRevision: number;
  readonly authorityGeneration: number;
  /** `owner/name` in lower case. */
  readonly repo: string;
  /** The commit the attempt started from. */
  readonly baseSha: string;
  /** The branch the Hub recorded with the attempt. */
  readonly baseBranch?: string | undefined;
  /** Absent for work that opens its own pull request. */
  readonly round?: RoundClaim;
  /** The merged pull request that a follow-up settles. `baseSha` is then its
   * merge commit. Absent for any other work. */
  readonly followup?: {
    readonly prNumber: number;
    /** The issue of the merge. Absent when the branch names one of GitHub. */
    readonly issueWorkId?: string;
    /** The Hub supports GitHub state-label cleanup. */
    readonly clearStateLabels?: true;
    /** The Hub's GitHub pickup label. Closing the issue never removes it. */
    readonly pickupLabel?: string;
    /** An owner handed the pull request over. */
    readonly takenOver?: true;
  };
}

export const digestOf = (bytes: string | Uint8Array) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

const unusable = (what: string) => new PublicationProblem("failed", what);

function readMeasured(
  directory: string,
  artifact: Proposal["artifacts"][number],
): Buffer {
  const { kind, relativePath, digest, sizeBytes } = artifact;
  let file: number;
  try {
    file = openSync(
      join(directory, relativePath),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch {
    throw unusable(`The ${kind} file cannot be read`);
  }
  try {
    const stat = fstatSync(file);
    if (!stat.isFile() || stat.size !== sizeBytes)
      throw unusable(`The ${kind} file is not the one the harness measured`);
    const bytes = readFileSync(file);
    if (digestOf(bytes) !== digest)
      throw unusable(`The ${kind} file is not the one the harness measured`);
    return bytes;
  } finally {
    closeSync(file);
  }
}

function atMostOne(
  proposal: Proposal,
  kind:
    | "patch"
    | "pr-draft"
    | "review-reply"
    | "followup-verdict"
    | "tracker-update",
) {
  const [found, ...more] = proposal.artifacts.filter(
    (artifact) => artifact.kind === kind,
  );
  if (more.length > 0)
    throw unusable(`The proposal has more than one ${kind} file`);
  return found;
}

function contentOf(directory: string, artifact: Proposal["artifacts"][number]) {
  const text = readMeasured(directory, artifact);
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(text),
    ) as unknown;
  } catch {
    throw unusable(`The ${artifact.kind} file is not JSON`);
  }
}

function requireOwn(claim: PublicationClaim, proposal: Proposal) {
  if (
    proposal.workId !== claim.workId ||
    proposal.attempt !== claim.attempt ||
    proposal.evidenceRevision !== claim.evidenceRevision
  )
    throw unusable("The proposal belongs to another attempt");
}

/** What the proposal says its patch is. A follow-up never has one. */
export const patchDigestOf = (proposal: Proposal): string | undefined =>
  "patchDigest" in proposal ? proposal.patchDigest : undefined;

/** The patch, if there is one and it belongs to this claim. */
function readPatch(
  claim: PublicationClaim,
  proposal: Proposal,
  directory: string,
) {
  requireOwn(claim, proposal);
  const file = atMostOne(proposal, "patch");
  if (file?.digest !== patchDigestOf(proposal))
    throw unusable("The proposal names another patch");
  return file && readMeasured(directory, file);
}

/** The patch and the text of the pull request. */
export function readProposal(
  claim: PublicationClaim,
  proposal: Proposal,
  directory: string,
) {
  const patch = readPatch(claim, proposal, directory);
  const text = atMostOne(proposal, "pr-draft");
  if (!patch || !text)
    throw unusable("The proposal lacks its patch or the pull request's text");
  const draft = contentOf(directory, text);
  if (!isPrDraft(draft) || /\p{Cc}/u.test(draft.title) || !draft.title.trim())
    throw unusable("The text of the pull request has no usable title or body");
  return {
    patch,
    patchDigest: patchDigestOf(proposal),
    title: draft.title.trim(),
    body: draft.body,
  };
}

/** What the agent found of the merge, and what it asks to write about it. */
export function readFollowup(
  claim: PublicationClaim,
  proposal: Proposal,
  directory: string,
) {
  requireOwn(claim, proposal);
  const file = atMostOne(proposal, "followup-verdict");
  const verdict = file && contentOf(directory, file);
  if (!isFollowupVerdict(verdict) || verdict.mergeSha !== claim.baseSha)
    throw unusable("The proposal has no verdict on this merge");
  const asked = atMostOne(proposal, "tracker-update");
  const content = asked && contentOf(directory, asked);
  if (content !== undefined && !isTrackerUpdate(content))
    throw unusable("The tracker writes of the proposal cannot be read");
  return {
    summary: verdict.summary,
    arms: verdict.settledArms,
    updates: content?.updates ?? [],
  };
}

/** What a round hands over: a patch, replies to threads it was assigned, or
 * both. A repair whose failed checks are all outside the change hands over
 * neither. Whatever the agent wrote to a thread is posted, also when it leaves
 * the decision to a person. */
export function readRound(
  claim: PublicationClaim,
  proposal: Proposal,
  directory: string,
) {
  const patch = readPatch(claim, proposal, directory);
  if (!("threadOutcomes" in proposal)) {
    // A round may find that none of the failed checks is the change's own.
    if (
      !patch &&
      !("unrelatedChecks" in proposal && proposal.unrelatedChecks?.length)
    )
      throw unusable("The round has no patch");
    return { patch, replies: [] };
  }
  const outcomes = new Map(
    proposal.threadOutcomes.map((one) => [one.threadId, one]),
  );
  // Nothing was fixed if no patch came with it, so nobody may be told so.
  if (
    !patch &&
    proposal.threadOutcomes.some(({ disposition }) => disposition === "fixed")
  )
    throw unusable("The round claims a fix and has no patch");
  const file = atMostOne(proposal, "review-reply");
  const content = file && contentOf(directory, file);
  if (content !== undefined && !isReviewReply(content))
    throw unusable("The replies of the round cannot be read");
  const replies = content?.replies ?? [];
  if (
    new Set(replies.map(({ threadId }) => threadId)).size !== replies.length ||
    replies.some(
      ({ threadId, threadRevision }) =>
        outcomes.get(threadId)?.threadRevision !== threadRevision,
    )
  )
    throw unusable("The round replies to something it was not given");
  if (!patch && !replies.length)
    throw unusable("The round changed nothing and answered nobody");
  return {
    patch,
    replies: replies.map((reply) => ({
      ...reply,
      // Only a fixed thread is resolved; replied, deferred, needs-human and
      // rejected stay open. Older proposals can also ask to leave fixed open.
      resolve:
        reply.resolve !== false &&
        outcomes.get(reply.threadId)?.disposition === "fixed",
    })),
  };
}
