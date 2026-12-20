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
  FollowupProposedReply,
  PickupProposedReply,
} from "@jig/protocol/contract";
import {
  isFollowupVerdict,
  isPrDraft,
  isTrackerUpdate,
} from "@jig/protocol/worker-files";
import { PublicationProblem } from "./problem.ts";

export type Proposal = (PickupProposedReply | FollowupProposedReply)["payload"];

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
  /** The merged pull request that a follow-up settles. `baseSha` is then its
   * merge commit. Absent for work that opens its own pull request. */
  readonly followup?: { readonly prNumber: number };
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
  kind: "patch" | "pr-draft" | "followup-verdict" | "tracker-update",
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

/** The patch and the text of the pull request, if they belong to this claim. */
export function readProposal(
  claim: PublicationClaim,
  proposal: Proposal,
  directory: string,
) {
  requireOwn(claim, proposal);
  const file = atMostOne(proposal, "patch");
  const text = atMostOne(proposal, "pr-draft");
  if (!file || !text || !("patchDigest" in proposal))
    throw unusable("The proposal lacks its patch or the pull request's text");
  if (file.digest !== proposal.patchDigest)
    throw unusable("The proposal names another patch");
  const patch = readMeasured(directory, file);
  const draft = contentOf(directory, text);
  if (!isPrDraft(draft) || /\p{Cc}/u.test(draft.title) || !draft.title.trim())
    throw unusable("The text of the pull request has no usable title or body");
  return {
    patch,
    patchDigest: proposal.patchDigest,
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
    blocked: verdict.settledArms
      .filter(({ status }) => status === "blocked")
      .map(({ armId }) => armId),
    updates: content?.updates ?? [],
  };
}
