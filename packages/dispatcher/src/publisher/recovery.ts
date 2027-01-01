// Scope: what a later process of this host may publish of an attempt: a pickup's
// saved approval and the exact push it authorized, or the kept result of any
// agent that the Hub may not have heard of.
import { effectDigest } from "@jig/protocol/effect-journal";
import { diskRefusal, writeIfTaken } from "../disk-refusal.ts";
import type { EffectTry } from "../effects/journal.ts";
import type { PublishEffect } from "./effects.ts";
import { PublicationProblem } from "./problem.ts";
import type { Proposal, PublicationClaim } from "./proposal.ts";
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

/** Results that the disk refused to save so far. */
const unsaved = new WeakMap<
  Proposal,
  { readonly publication: Publication; readonly save: () => void }
>();

/** Keep what an agent left, `again` with what is known of its run. Its room was
 * taken before it started, so a full disk takes it too. A disk that refuses even
 * that leaves the result to this process, which saves it in `whileSaved`. */
export function keepResult(
  { round, followup }: PublicationClaim,
  publication: Publication,
  result: KeptResult,
  again: boolean,
) {
  const save = () => writeIfTaken(() => publication.answer(result, again));
  save();
  if (publication.answered()) unsaved.delete(result.proposal);
  else unsaved.set(result.proposal, { publication, save });
  if (round || followup) publication.keep(result);
}

/** Do the next step of a result. One that is not saved yet is saved first, if
 * the disk has room now. A step that then finds none gets the room of that late
 * copy, so that the copy never holds up what would be done without it. */
export async function whileSaved(
  proposal: Proposal,
  signal: AbortSignal,
  step: () => Promise<unknown>,
) {
  const late = signal.aborted ? undefined : unsaved.get(proposal);
  const save = () => late?.publication.answered() ?? late?.save();
  save();
  try {
    return await step();
  } catch (error) {
    const isSaved = late?.publication.answered();
    if (!isSaved || signal.aborted || !diskRefusal(error)) throw error;
  }
  late?.publication.forget();
  try {
    return await step();
  } finally {
    save();
  }
}

/** The result of an agent that had ended. The Hub may not have it yet. Each
 * write of a repair round or a follow-up may be done or not: the effect ledger
 * and the forge say which. A pickup's has written nothing, and once the Hub is
 * known to hold it, its own records say how it goes on. */
export function keptResult(
  claim: PublicationClaim,
  publication: Publication,
  history: readonly EffectTry[],
): KeptResult | undefined {
  const isPickup = !claim.round && !claim.followup;
  if (isPickup && (publication.toldEarlier() || !isUnpushed(history)))
    return undefined;
  const kept =
    (isPickup ? undefined : publication.kept()) ?? publication.answered();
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

const isUnpushed = (history: readonly EffectTry[]) =>
  history.every(
    ({ request, step }) =>
      request.effectKind !== "git.push" || UNSENT.includes(step),
  );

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
    isUnpushed(history)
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
        keptResult(claim, publication, history),
        neverPushed(claim, publication, history),
        savedApproval(claim, publication, history),
      ].some(Boolean)
    );
  } catch (error) {
    if (error instanceof PublicationProblem) return false;
    throw error;
  }
}
