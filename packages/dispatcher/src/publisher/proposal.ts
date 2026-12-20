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
import type { PickupProposedReply } from "@jig/protocol/contract";
import { isPrDraft } from "@jig/protocol/worker-files";
import { PublicationProblem } from "./problem.ts";

export type Proposal = PickupProposedReply["payload"];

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
}

export const digestOf = (bytes: string | Uint8Array) =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

const unusable = (what: string) => new PublicationProblem("failed", what);

/** The branch of an attempt. The host names it, so an agent cannot choose
 * where its work goes, and no two attempts share one. */
export function branchFor({
  workId,
  attempt,
}: Pick<PublicationClaim, "workId" | "attempt">): string {
  const item = /:([A-Za-z0-9-]{1,64})$/.exec(workId)?.[1];
  const name = item ?? digestOf(workId).slice(-16);
  return `jig/issue-${name}-${attempt}`;
}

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

function only(proposal: Proposal, kind: "patch" | "pr-draft") {
  const [found, ...more] = proposal.artifacts.filter(
    (artifact) => artifact.kind === kind,
  );
  if (!found || more.length > 0)
    throw unusable(`The proposal does not have exactly one ${kind} file`);
  return found;
}

/** The patch and the text of the pull request, if they belong to this claim. */
export function readProposal(
  claim: PublicationClaim,
  proposal: Proposal,
  directory: string,
) {
  if (
    proposal.workId !== claim.workId ||
    proposal.attempt !== claim.attempt ||
    proposal.evidenceRevision !== claim.evidenceRevision
  )
    throw unusable("The proposal belongs to another attempt");
  const patchFile = only(proposal, "patch");
  if (patchFile.digest !== proposal.patchDigest)
    throw unusable("The proposal names another patch");
  const patch = readMeasured(directory, patchFile);
  const text = readMeasured(directory, only(proposal, "pr-draft"));
  let draft: unknown;
  try {
    draft = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(text));
  } catch {
    throw unusable("The text of the pull request is not JSON");
  }
  if (!isPrDraft(draft) || /\p{Cc}/u.test(draft.title) || !draft.title.trim())
    throw unusable("The text of the pull request has no usable title or body");
  return { patch, title: draft.title.trim(), body: draft.body };
}
