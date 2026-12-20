/**
 * The shared records on the forge (`shared.ts`): the follow-up marker is a
 * comment on the merged pull request, a claim of the forge-claims module
 * (`forge-claims.ts`) of the kind `followup-claims.ts` describes. A run's
 * end is written by editing its marker's own comment, so a marker and its end
 * are one comment, and every read goes through the module's trusted listing:
 * a comment counts only when the caller's own forge login wrote it or the
 * forge vouches for its author as a verified repository writer.
 *
 * A claim posts the marker and reads it back. The forge offers no
 * conditional create for a comment and its listing can lag, so the read-back
 * reads again a bounded number of times while the listing does not show the
 * caller's own comment, and then reports it `missing` rather than counting a
 * comment it never saw; of the markers on the follow-up the earliest trusted
 * comment wins. What this cannot close is `forge-claims.ts`'s residue: two
 * read-backs that each lag past the other's comment both read themselves the
 * winner. The follow-up's re-check before each act is the backstop there, and
 * the next read that lists both shows the earlier as the winner.
 *
 * These records coordinate follow-ups; nothing reads one as leave for an act
 * a person takes.
 *
 * Every forge call goes through `ghCall` (`../../../../../plugin/shared/proc.ts`), under its deadline,
 * or under the caller's `timeoutSec` where that is shorter; every method
 * returns an `Outcome`.
 */
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../plugin/shared/outcome.ts";
import {
  amend,
  type ClaimTarget,
  check as checkClaim,
  type Deadline,
  type ListedClaim,
  list as listClaims,
  post as postClaim,
  type Standing,
  withdraw,
} from "./forge-claims.ts";
import {
  doneClaim,
  FOLLOWUP_CLAIM,
  FOLLOWUP_KEY,
  manualClaim,
  saysOf,
} from "./followup-claims.ts";
import type {
  CheckAnswer,
  ClaimAnswer,
  ClaimCode,
  ManualDraft,
  PullSharedTarget,
  ReadBackRule,
  SharedClaim,
  SharedRecords,
} from "./shared.ts";
import { localWriter } from "../../../../../plugin/shared/records/writer.ts";

export interface ForgeSharedOptions {
  /** The caller's own forge login, whose markers it trusts; `null` when unknown. */
  login: string | null;
  /** Each forge call's deadline in seconds, where it is to be shorter than `GH_CALL_TIMEOUT`'s. */
  timeoutSec?: number;
}

const targetOf = (t: PullSharedTarget): ClaimTarget => ({
  repo: t.repo,
  number: t.pr,
});

/** A listed comment as a shared claim. */
function sharedOf(c: ListedClaim, pr: number): SharedClaim {
  return {
    id: c.id,
    login: c.login,
    createdAt: c.createdAt,
    trusted: c.trusted,
    ...(c.authorityUnverified === true ? { authorityUnverified: true } : {}),
    says: c.record.ok ? ok(saysOf(c.record.value, pr)) : c.record,
  };
}

/** Whether the caller's own marker reads as a person's run posted it, not yet done. */
function readsAsPosted(own: SharedClaim): boolean {
  if (!own.trusted || !own.says.ok) return false;
  return own.says.value.run === "manual" && !own.says.value.ended;
}

/**
 * A read-back's standing as the claim's answer: an earlier trusted marker
 * wins whatever its record says; a marker the read never listed is
 * `missing`; one whose body no longer says what its poster wrote is
 * `altered`, except a marker a person finished meanwhile, whose completion
 * stands.
 */
function answerOf(
  pr: number,
  id: number,
  seen: Outcome<Standing, "unreadable">,
): ClaimAnswer {
  if (!seen.ok) return { kind: "unreadable", id, reason: seen.failure.reason };
  const { verdict, winner, own, listing } = seen.value;
  const earlier = listing.find((c) => c.id === winner?.id);
  if (verdict === "lost-to" && earlier !== undefined)
    return { kind: "earlier", id, by: sharedOf(earlier, pr) };
  if (own === null || !own.trusted)
    return {
      kind: "missing",
      id,
      reason:
        seen.value.reason ||
        `the read-back does not list the posted marker (comment ${id})`,
    };
  const mine = sharedOf(own, pr);
  if (verdict === "holds" && readsAsPosted(mine)) return { kind: "holds", id };
  // A person finished the run between the post and the read-back: the completion stands.
  if (mine.says.ok && mine.says.value.run === "manual" && mine.says.value.ended)
    return { kind: "done", id };
  return {
    kind: "altered",
    id,
    reason: `the posted marker (comment ${id}) no longer reads as posted`,
  };
}

/** A re-check's standing as the interface answers it. */
function checkAnswer(pr: number, seen: Standing): CheckAnswer {
  const won = seen.listing.find((c) => c.id === seen.winner?.id);
  return {
    verdict: seen.verdict,
    own: seen.own === null ? null : sharedOf(seen.own, pr),
    winner: won === undefined ? null : sharedOf(won, pr),
    reason: seen.reason,
  };
}

/** The follow-up markers on the forge, read and written as `opts.login`. */
export function forgeShared(opts: ForgeSharedOptions): SharedRecords {
  const self = opts.login;
  const deadline: Deadline =
    opts.timeoutSec === undefined ? {} : { timeoutSec: opts.timeoutSec };

  async function post(
    target: PullSharedTarget,
    draft: ManualDraft,
    rule: ReadBackRule,
  ): Promise<Outcome<ClaimAnswer, ClaimCode>> {
    const time =
      rule.timeoutSec === undefined
        ? deadline
        : {
            ...deadline,
            timeoutSec: Math.min(
              deadline.timeoutSec ?? Infinity,
              rule.timeoutSec,
            ),
          };
    const posted = await postClaim(
      targetOf(target),
      FOLLOWUP_CLAIM,
      manualClaim(draft.pr, draft.writer),
      { self, rule, ...time },
    );
    if (!posted.ok)
      return posted.failure.code === "no-comment-id"
        ? failed("no-claim-id", posted.failure.reason)
        : failed("not-posted", posted.failure.reason);
    const { id, standing } = posted.value;
    return ok(answerOf(target.pr, id, standing));
  }

  return {
    claim: (target, draft, rule = {}) => post(target, draft, rule),
    async check(target, own) {
      const seen = await checkClaim(
        targetOf(target),
        FOLLOWUP_CLAIM,
        FOLLOWUP_KEY,
        own,
        { self, ...deadline },
      );
      return seen.ok ? ok(checkAnswer(target.pr, seen.value)) : seen;
    },
    async end(target, own) {
      const listing = await listClaims(
        targetOf(target),
        FOLLOWUP_CLAIM,
        self,
        deadline,
      );
      if (!listing.ok) return listing;
      const mine = listing.value.find((c) => c.id === own);
      if (mine === undefined || !mine.trusted || !mine.record.ok)
        return failed(
          "not-own",
          `comment ${own} is not a trusted ${FOLLOWUP_CLAIM.name} marker that reads on PR #${target.pr}`,
        );
      const r = await amend(
        targetOf(target),
        FOLLOWUP_CLAIM,
        own,
        doneClaim(mine.record.value, target.pr, localWriter("forge", self)),
        deadline,
      );
      return r.ok ? ok(undefined) : failed("not-written", r.failure.reason);
    },
    async release(target, own) {
      const r = await withdraw({ repo: target.repo }, own, deadline);
      return r.ok
        ? ok(undefined)
        : failed(
            r.failure.code === "not-found" ? "not-found" : "not-released",
            r.failure.reason,
          );
    },
  };
}
