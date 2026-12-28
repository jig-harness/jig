// Scope: what a later process of this host may publish of an attempt: a pickup's
// saved approval and the exact push it authorized, or the kept result of a
// repair round or a follow-up.
import { effectDigest } from "@jig/protocol/effect-journal";
import type { EffectTry } from "../effects/journal.ts";
import type { PublishEffect } from "./effects.ts";
import { PublicationProblem } from "./problem.ts";
import type { PublicationClaim } from "./proposal.ts";
import type { KeptResult, Prepared, Publication } from "./publications.ts";

function matchesPush(
  claim: PublicationClaim,
  prepared: Prepared,
  effect: EffectTry,
) {
  const { request } = effect;
  const { workId, attempt, leaseId } = claim;
  if (
    request.effectKind !== "git.push" ||
    !("expectedNewHeadSha" in request.target) ||
    !prepared.patchDigest ||
    request.leaseId !== leaseId ||
    !effect.invocationId
  )
    return false;
  const expected = pushEffect(
    claim,
    prepared,
    prepared.patchDigest,
    request.target.publicationDecisionId,
  );
  return (
    request.effectDigest === effectDigest({ ...expected, workId, attempt })
  );
}

/** Keep what the agent of a repair round or a follow-up left. */
export function keepResult(
  { round, followup }: PublicationClaim,
  publication: Publication,
  result: KeptResult,
) {
  if (round || followup) publication.keep(result);
}

/** The result of a repair round or a follow-up whose agent had ended. The Hub
 * may not have it yet, and each of its writes may be done or not: the effect
 * ledger and the forge say which. */
export function keptResult(
  claim: PublicationClaim,
  publication: Publication,
): KeptResult | undefined {
  if (!claim.round && !claim.followup) return undefined;
  const kept = publication.kept();
  return kept?.proposal.workId === claim.workId &&
    kept.proposal.attempt === claim.attempt
    ? kept
    : undefined;
}

/** The approval is for this immutable record. Dashboard approval went
 * through the Hub when the push was consumed, so use its journaled decision.
 * A pickup with no protected file is published without one. */
export function savedApproval(
  claim: PublicationClaim,
  publication: Publication,
  history: readonly EffectTry[],
) {
  if (claim.round || claim.followup) return undefined;
  const prepared = publication.prepared();
  if (!prepared || prepared.round || prepared.followup) return undefined;
  const push = history.findLast((effect) =>
    matchesPush(claim, prepared, effect),
  );
  const dashboard =
    push &&
    "publicationDecisionId" in push.request.target &&
    push.request.target.publicationDecisionId ===
      publication.dashboardApproval(prepared.id) &&
    ["handed-over", "applied", "uncertain"].includes(push.step);
  // A pickup that changes no protected file needs nobody's approval. Only its
  // push shows that the Hub had the proposal.
  const unasked = push && prepared.protectedFiles?.length === 0;
  return publication.approved(prepared.id) || dashboard || unasked
    ? { prepared, push }
    : undefined;
}

/** The steps of a try before its hand-over: nothing of it can have happened. */
const UNSENT: readonly EffectTry["step"][] = [
  "reserving",
  "reserved",
  "consuming",
  "not-started",
];

/** A pickup whose result the Hub has and whose push was never handed over. A
 * later process of this host may still wait for its approval and push it. When
 * the last one ended while it asked again, about a longer list of protected
 * files, `untold` is the result whose new question the Hub may not have. */
export function neverPushed(
  claim: PublicationClaim,
  publication: Publication,
  history: readonly EffectTry[],
) {
  if (claim.round || claim.followup || publication.ended()) return undefined;
  const prepared = publication.prepared();
  if (!prepared) return undefined;
  const told = publication.proposed(prepared.id);
  const untold =
    !told && publication.toldEarlier() ? publication.kept() : undefined;
  return prepared.patchDigest &&
    (told || untold) &&
    !prepared.round &&
    !prepared.followup &&
    history.every(
      ({ request, step }) =>
        request.effectKind !== "git.push" || UNSENT.includes(step),
    )
    ? { prepared, patchDigest: prepared.patchDigest, untold }
    : undefined;
}

export function pushEffect(
  claim: PublicationClaim,
  { repo, branch, commit, baseSha, round }: Prepared,
  patchDigest: string,
  publicationDecisionId?: string,
): Extract<PublishEffect, { effectKind: "git.push" }> {
  return {
    effectKind: "git.push",
    target: {
      repo,
      branch,
      expectedHeadSha: round ? baseSha : null,
      expectedNewHeadSha: commit,
      ...(publicationDecisionId ? { publicationDecisionId } : {}),
      patchDigest,
      bindingAuthorityGeneration: claim.authorityGeneration,
    },
  };
}

/** Whether a later process of this host has something of the attempt to go on
 * with: a question to tell, or a result to publish. */
export function goesOn(
  claim: PublicationClaim,
  publication: Publication,
  history: readonly EffectTry[],
): boolean {
  try {
    return (
      publication.ended()?.end.state === "asked" ||
      [
        keptResult(claim, publication),
        neverPushed(claim, publication, history),
        savedApproval(claim, publication, history),
      ].some(Boolean)
    );
  } catch (error) {
    if (error instanceof PublicationProblem) return false;
    throw error;
  }
}
