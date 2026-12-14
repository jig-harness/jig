/**
 * The shared records on the forge (`shared.ts`'s first implementation): each
 * claim is a comment on the pull request its launch concerns, a claim of the
 * forge-claims module (`forge-claims.ts`) of the kind its stage publishes
 * (`launch-claims.ts`): the launch claim for a drive, the follow-up marker
 * for a follow-up. A launch's end is written by editing its claim's own
 * comment, so a record and its end are one comment, and every read goes
 * through the module's trusted listing: a comment counts only when the
 * caller's own forge login wrote it or the forge vouches for its author as an
 * verified repository writer.
 *
 * A drive's claim first reads the pull request's launch claims: a current
 * claim with no end holds the launch (`held`), and nothing is posted; a
 * trusted claim that does not read leaves the launch unclaimed until a person
 * settles it. Otherwise it posts a claim on the attempt after the latest and
 * reads it back. The forge offers no conditional create for a comment and its
 * listing can lag, so the read-back reads again a bounded number of times
 * while the listing does not show the caller's own comment, and then reports
 * it `missing` rather than counting a comment it never saw; of the claims on
 * one attempt the earliest trusted comment wins. What this cannot close is
 * `forge-claims.ts`'s residue: two read-backs that each lag past the other's
 * comment both read themselves the winner. The stage's own refusal is the
 * backstop there (the drive's lock and ledger claim, a follow-up's re-check
 * before each act), and the next read that lists both shows the earlier as
 * the winner.
 *
 * These records coordinate launches between hosts; nothing reads one as
 * leave for an act a person takes.
 *
 * Every forge call goes through `ghCall` (`../proc.ts`), under its deadline,
 * or under the caller's `timeoutSec` where that is shorter; every method
 * returns an `Outcome`, and each read and write is reported to the caller's
 * `record` for its receipt.
 */
import { isRecord } from "../guards.ts";
import { failed, ok, type Outcome } from "../outcome.ts";
import { ghCall } from "../proc.ts";
import {
  amend,
  type ClaimTarget,
  check as checkClaim,
  type Deadline,
  type ListedClaim,
  list as listClaims,
  listedFrom,
  post as postClaim,
  type Standing,
  withdraw,
} from "./forge-claims.ts";
import {
  DRIVE_KEY,
  draftClaim,
  endedClaim,
  FOLLOWUP_KEY,
  kindOf,
  launchClaim,
  saysOf,
} from "./launch-claims.ts";
import {
  type CheckAnswer,
  type ClaimAnswer,
  type ClaimCode,
  current,
  type ForgeSharedStage,
  isPickupTarget,
  isPullTarget,
  type LaunchDraft,
  type LaunchEnd,
  nextAttempt,
  open,
  type PullLaunchDraft,
  type PullSharedTarget,
  type ReadBackRule,
  type ReadClaim,
  sameRefusedChange,
  type SharedBudget,
  type SharedClaim,
  type SharedOp,
  type SharedRecords,
  type SharedStage,
  type SharedTarget,
  sharedTargetName,
  unreadable,
} from "./shared.ts";
import { localWriter } from "./writer.ts";
import { isoFromMs } from "../time.ts";

export interface ForgeSharedOptions {
  /** The caller's own forge login, whose claims it trusts; `null` when unknown. */
  login: string | null;
  /** Told of each read and write, for the caller's receipt. */
  record?: (op: SharedOp) => void;
  /** Each forge call's deadline in seconds, where it is to be shorter than `GH_CALL_TIMEOUT`'s. */
  timeoutSec?: number;
  /**
   * Optional cached pull-request comment listing reader, used by callers that
   * already listed and verified the pull request's comments in the same pass.
   */
  readComments?: (
    target: PullSharedTarget,
  ) => Promise<Outcome<readonly unknown[], "unreadable">>;
}

const targetOf = (t: PullSharedTarget): ClaimTarget => ({
  repo: t.repo,
  number: t.pr,
});
const named = (t: SharedTarget) => sharedTargetName(t);

/** Why a pickup claim cannot be made on `t`, which names a pull request instead. */
const pickupMismatch = (t: SharedTarget) =>
  `pickup claims require a pickup target, got ${named(t)}`;

/** Why a pull-request stage's claim cannot be made on `t`, which names a pickup work key instead. */
const pullMismatch = (stage: ForgeSharedStage, t: SharedTarget) =>
  `${stage} claims require a pull-request target, got ${named(t)}`;

const PICKUP_CHECK_REASON =
  "pickup claims use the tracker fence on the forge medium";

/** A listed comment as a shared claim of `stage`. */
function sharedOf(
  stage: ForgeSharedStage,
  c: ListedClaim,
  pr: number,
): SharedClaim {
  return {
    id: c.id,
    stage,
    login: c.login,
    createdAt: c.createdAt,
    trusted: c.trusted,
    ...(c.authorityUnverified === true ? { authorityUnverified: true } : {}),
    says: c.record.ok ? ok(saysOf(stage, c.record.value, pr)) : c.record,
  };
}

/**
 * The claims of `stage` among a pull request's comments already read, as
 * `list` reads them, for a reader that shares one read of the comments
 * between the ledger, the claims and the answers (`readComments`).
 */
function sharedClaimsFrom(
  stage: ForgeSharedStage,
  comments: readonly unknown[],
  target: PullSharedTarget,
  self: string | null,
): SharedClaim[] {
  return listedFrom(kindOf(stage), comments, targetOf(target), self).map((c) =>
    sharedOf(stage, c, target.pr),
  );
}

/** Whether a claim that reads is the draft's own launch: the same host and launch record. */
function sameLaunch(c: ReadClaim, draft: LaunchDraft): boolean {
  const says = c.says.value;
  return (
    draft.record !== null &&
    says.record === draft.record &&
    says.host === draft.host
  );
}

/** Why a pull request's launch claims leave its launch unclaimed: a trusted one does not read, for a person to settle; `null` when none. */
function damaged(claims: readonly SharedClaim[]): string | null {
  const [bad] = unreadable(claims);
  if (bad === undefined) return null;
  const why = bad.says.ok ? "" : `: ${bad.says.failure.reason}`;
  return `a trusted launch claim (comment ${bad.id} by ${bad.login}) does not read${why}; a person settles it`;
}

/** Whether a claim acts on the ledger facts the draft acts on. */
function sameFacts(c: ReadClaim, draft: LaunchDraft): boolean {
  return draft.facts != null && c.says.value.facts === draft.facts;
}

/** Whether a claim's launch ended on a driver's refusal of a second driver. */
function refusedEnd(c: ReadClaim, draft: LaunchDraft): boolean {
  const end = c.says.value.end;
  return (
    end?.state === "ended" &&
    end.exit !== null &&
    (draft.refusals ?? []).includes(end.exit) &&
    sameRefusedChange(c.says.value.change, draft.change)
  );
}

/** Whether the current claim spent the explicit request, even if its wrapper refused. */
function spentRequest(c: ReadClaim, draft: LaunchDraft): boolean {
  const end = c.says.value.end;
  return (
    draft.onceOnFacts === true &&
    end !== null &&
    !(end.state === "died" && end.executed === false)
  );
}

/**
 * The answer the current claim gives a new launch before anything is posted:
 * the caller's own open claim for the same launch already holds it; another
 * launch's claim holds it while it has no end, or after it ended on a
 * driver's refusal on the draft's own ledger facts, which is the stage's
 * answer until they change. A takeover claims past an open claim only the
 * first time and only on other facts, since the driver it replaces is wedged
 * (a replay of a takeover already made stands behind a later claim of
 * another's, and a claim acting on the same facts is already in flight);
 * `null` when nothing holds the launch.
 */
function holder(
  claims: readonly SharedClaim[],
  draft: LaunchDraft,
): ClaimAnswer | null {
  const held = current(claims);
  if (held === null) return null;
  if (!open(held))
    return (refusedEnd(held, draft) || spentRequest(held, draft)) &&
      sameFacts(held, draft)
      ? { kind: "held", by: held }
      : null;
  if (sameLaunch(held, draft))
    return { kind: "holds", id: held.id, attempt: held.says.value.attempt };
  return draft.action === "takeover" &&
    draft.replay !== true &&
    !sameFacts(held, draft)
    ? null
    : { kind: "held", by: held };
}

/** Whether the caller's own claim reads as the draft posted it. */
function readsAsPosted(own: SharedClaim, draft: LaunchDraft): boolean {
  if (!own.trusted || !own.says.ok) return false;
  const says = own.says.value;
  if (says.run !== draft.run) return false;
  if (draft.run === "manual") return says.end === null;
  return says.record === draft.record && says.end === null;
}

/**
 * A read-back's standing as the claim's answer: an earlier trusted claim
 * wins whatever its record says; a claim the read never listed is
 * `missing`; one whose body no longer says what its poster wrote is
 * `altered`, except a person's follow-up claim marked done meanwhile, whose
 * completion stands.
 */
export function answerOf(
  stage: ForgeSharedStage,
  pr: number,
  id: number,
  seen: Outcome<Standing, "unreadable">,
  draft: LaunchDraft,
  attempt: number,
): ClaimAnswer {
  if (!seen.ok) return { kind: "unreadable", id, reason: seen.failure.reason };
  const { verdict, winner, own, listing } = seen.value;
  const earlier = listing.find((c) => c.id === winner?.id);
  if (verdict === "lost-to" && earlier !== undefined)
    return { kind: "earlier", id, by: sharedOf(stage, earlier, pr) };
  if (own === null || !own.trusted)
    return {
      kind: "missing",
      id,
      reason:
        seen.value.reason ||
        `the read-back does not list the posted claim (comment ${id})`,
    };
  const mine = sharedOf(stage, own, pr);
  if (verdict === "holds" && readsAsPosted(mine, draft))
    return { kind: "holds", id, attempt };
  // A person finished the manual run between the post and the read-back: the completion stands.
  if (
    draft.run === "manual" &&
    mine.says.ok &&
    mine.says.value.run === "manual" &&
    mine.says.value.end !== null
  )
    return { kind: "done", id };
  return {
    kind: "altered",
    id,
    reason: `the posted claim (comment ${id}) no longer reads as posted`,
  };
}

/** A re-check's standing as the interface answers it. */
function checkAnswer(
  stage: ForgeSharedStage,
  pr: number,
  seen: Standing,
): CheckAnswer {
  const won = seen.listing.find((c) => c.id === seen.winner?.id);
  return {
    verdict: seen.verdict,
    own: seen.own === null ? null : sharedOf(stage, seen.own, pr),
    winner: won === undefined ? null : sharedOf(stage, won, pr),
    reason: seen.reason,
  };
}

/**
 * A drive claim holds the launch only while it is the pull request's current
 * claim and has no end: the re-check weighs the claim on its own attempt, so
 * an earlier attempt's claim still reads as holding after a takeover won a
 * later one, and an ended claim still wins its attempt. Anything else is
 * `lost-to` the current claim, or `lost` when none is open.
 */
function stillCurrent(
  answer: CheckAnswer,
  own: number,
  claims: readonly SharedClaim[],
): CheckAnswer {
  if (answer.verdict !== "holds" || claims.length === 0) return answer;
  const now = current(claims);
  if (now !== null && now.id === own && open(now)) return answer;
  if (now !== null && now.id !== own && open(now))
    return {
      ...answer,
      verdict: "lost-to",
      winner: now,
      reason: `a later launch claim (comment ${now.id}, attempt ${now.says.value.attempt}) holds the launch`,
    };
  return {
    ...answer,
    verdict: "lost",
    winner: null,
    reason: `the claim (comment ${own}) no longer holds the launch: it has an end or no open claim is current`,
  };
}

/** What is left of the forge's core budget, as `gh api rate_limit` reports it, or why it does not read. */
async function readBudget(
  deadline: Deadline,
): Promise<Outcome<SharedBudget, "unreadable">> {
  const r = await ghCall(["api", "rate_limit"], {
    stderr: "pipe",
    ...deadline,
  });
  return r.code === 0
    ? budgetOf(r.stdout)
    : failed("unreadable", `the rate limit does not read: gh exited ${r.code}`);
}

/** The core budget `gh api rate_limit` reports, or why it does not read. */
function budgetOf(stdout: string): Outcome<SharedBudget, "unreadable"> {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    return failed("unreadable", "the rate limit is not JSON");
  }
  const core =
    isRecord(value) && isRecord(value.resources)
      ? value.resources.core
      : undefined;
  if (
    !isRecord(core) ||
    typeof core.remaining !== "number" ||
    typeof core.limit !== "number" ||
    typeof core.reset !== "number"
  )
    return failed("unreadable", "the rate limit names no core budget");
  return ok({
    remaining: core.remaining,
    limit: core.limit,
    resetAt: isoFromMs(core.reset * 1000),
  });
}

/**
 * A `listRepository` that reads each pull request's claims through `list`,
 * one after another. A pickup claim is keyed by its tracker item, never by a
 * pull request, so the pickup stage has no entry for any of `prs`.
 */
function listEach(
  list: SharedRecords["list"],
): SharedRecords["listRepository"] {
  return async (repo, prs, stage) => {
    const out = new Map<number, Outcome<SharedClaim[], "unreadable">>();
    if (stage === "pickup") return out;
    for (const pr of prs) out.set(pr, await list({ repo, pr }, stage));
    return out;
  };
}

/** The shared records on the forge, read and written as `opts.login`. */
export function forgeShared(opts: ForgeSharedOptions): SharedRecords {
  const self = opts.login;
  const deadline: Deadline =
    opts.timeoutSec === undefined ? {} : { timeoutSec: opts.timeoutSec };
  const note = (op: SharedOp["op"], target: string, done: boolean) =>
    opts.record?.({ op, target, ok: done });

  async function list(
    target: SharedTarget,
    stage: SharedStage,
  ): Promise<Outcome<SharedClaim[], "unreadable">> {
    if (stage === "pickup")
      return isPickupTarget(target)
        ? ok([])
        : failed("unreadable", pickupMismatch(target));
    if (!isPullTarget(target))
      return failed("unreadable", pullMismatch(stage, target));
    if (opts.readComments !== undefined) {
      const listing = await opts.readComments(target);
      note("list", named(target), listing.ok);
      return listing.ok
        ? ok(sharedClaimsFrom(stage, listing.value, target, self))
        : listing;
    }
    const listing = await listClaims(
      targetOf(target),
      kindOf(stage),
      self,
      deadline,
    );
    note("list", named(target), listing.ok);
    return listing.ok
      ? ok(listing.value.map((c) => sharedOf(stage, c, target.pr)))
      : listing;
  }

  /** A drive's claim: read first, then post on the next attempt unless a current claim with no end holds the launch. */
  async function claimDrive(
    target: PullSharedTarget,
    draft: PullLaunchDraft,
    rule: ReadBackRule,
  ): Promise<Outcome<ClaimAnswer, ClaimCode>> {
    const listing = await list(target, "drive");
    if (!listing.ok) return listing;
    const bad = damaged(listing.value);
    if (bad !== null) return failed("unreadable", bad);
    const held = holder(listing.value, draft);
    if (held !== null) return republished(target, listing.value, draft, held);
    return post(target, draft, nextAttempt(listing.value), rule);
  }

  /**
   * The answer a held launch gives, once its own open claim names the changes
   * the draft acts on now: a replay that moved to a newer change publishes it
   * and the ones it moved on from before it launches, which other hosts
   * deduplicate against. A claim that cannot be rewritten holds nothing.
   */
  async function republished(
    target: PullSharedTarget,
    claims: readonly SharedClaim[],
    draft: PullLaunchDraft,
    held: ClaimAnswer,
  ): Promise<Outcome<ClaimAnswer, ClaimCode>> {
    if (held.kind !== "holds") return ok(held);
    const own = claims.find((c) => c.id === held.id);
    if (own === undefined || !own.says.ok) return ok(held);
    const wanted = [draft.change ?? null, ...(draft.earlier ?? [])];
    const says = own.says.value;
    const have = [says.change, ...(says.earlier ?? [])];
    if (wanted.join("\n") === have.join("\n")) return ok(held);
    const r = await amend(
      targetOf(target),
      kindOf("drive"),
      held.id,
      launchClaim(draft, held.attempt, says.at === "" ? undefined : says.at),
      deadline,
    );
    note("claim", named(target), r.ok);
    return r.ok
      ? ok(held)
      : failed(
          "not-posted",
          `the claim (comment ${held.id}) could not be rewritten with the change it acts on: ${r.failure.reason}`,
        );
  }

  async function post(
    target: PullSharedTarget,
    draft: PullLaunchDraft,
    attempt: number,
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
      kindOf(draft.stage),
      draftClaim(draft, attempt),
      { self, rule, ...time },
    );
    note("claim", named(target), posted.ok);
    if (!posted.ok)
      return posted.failure.code === "no-comment-id"
        ? failed("no-claim-id", posted.failure.reason)
        : failed("not-posted", posted.failure.reason);
    const { id, standing } = posted.value;
    note("list", named(target), standing.ok);
    return ok(answerOf(draft.stage, target.pr, id, standing, draft, attempt));
  }

  async function check(
    target: SharedTarget,
    stage: SharedStage,
    own: number,
  ): Promise<Outcome<CheckAnswer, "unreadable">> {
    if (stage === "pickup") {
      if (!isPickupTarget(target))
        return failed("unreadable", pickupMismatch(target));
      return ok({
        verdict: "holds",
        own: null,
        winner: null,
        reason: PICKUP_CHECK_REASON,
      });
    }
    if (!isPullTarget(target))
      return failed("unreadable", pullMismatch(stage, target));
    const attempt = await ownAttempt(target, stage, own);
    if (!attempt.ok) return attempt;
    const seen = await checkClaim(
      targetOf(target),
      kindOf(stage),
      stage === "drive" ? DRIVE_KEY : FOLLOWUP_KEY,
      own,
      { self, ...(attempt.value.attempt ?? {}), ...deadline },
    );
    note("check", named(target), seen.ok);
    if (!seen.ok) return seen;
    const answer = checkAnswer(stage, target.pr, seen.value);
    return ok(
      stage === "drive"
        ? stillCurrent(
            answer,
            own,
            seen.value.listing.map((c) => sharedOf(stage, c, target.pr)),
          )
        : answer,
    );
  }

  /** The attempt the caller's own drive claim names, which its re-check weighs it on; none for a follow-up, which has one claim. */
  async function ownAttempt(
    target: PullSharedTarget,
    stage: ForgeSharedStage,
    own: number,
  ): Promise<Outcome<{ attempt?: { generation?: number } }, "unreadable">> {
    if (stage !== "drive") return ok({});
    const listing = await list(target, "drive");
    if (!listing.ok) return listing;
    const mine = listing.value.find((c) => c.id === own);
    return ok({
      attempt: mine?.says.ok ? { generation: mine.says.value.attempt } : {},
    });
  }

  async function end(
    target: SharedTarget,
    stage: SharedStage,
    own: number,
    ended: LaunchEnd,
    host?: string,
    admission?: Parameters<SharedRecords["end"]>[5],
  ): Promise<Outcome<void, "unreadable" | "not-own" | "not-written">> {
    if (stage === "pickup")
      return isPickupTarget(target)
        ? ok(undefined)
        : failed("not-own", pickupMismatch(target));
    if (!isPullTarget(target))
      return failed("not-own", pullMismatch(stage, target));
    const listing = await listClaims(
      targetOf(target),
      kindOf(stage),
      self,
      deadline,
    );
    note("list", named(target), listing.ok);
    if (!listing.ok) return listing;
    const mine = listing.value.find((c) => c.id === own);
    if (mine === undefined || !mine.trusted || !mine.record.ok)
      return failed(
        "not-own",
        `comment ${own} is not a trusted ${kindOf(stage).name} claim that reads on ${named(target)}`,
      );
    const permitted = await admission?.beforeWrite();
    if (permitted?.ok === false) return permitted;
    const editDeadline =
      admission === undefined
        ? deadline
        : {
            ...deadline,
            timeoutSec: Math.min(
              deadline.timeoutSec ?? Infinity,
              admission.timeoutSec,
            ),
          };
    const r = await amend(
      targetOf(target),
      kindOf(stage),
      own,
      endedClaim(
        stage,
        mine.record.value,
        target.pr,
        ended,
        localWriter("forge", self),
        host,
      ),
      editDeadline,
    );
    note("end", named(target), r.ok);
    return r.ok ? ok(undefined) : failed("not-written", r.failure.reason);
  }

  return {
    medium: "forge",
    list,
    listRepository: listEach(list),
    async claim(target, draft, rule = {}) {
      if (draft.stage === "pickup")
        return isPickupTarget(target)
          ? ok({ kind: "holds", id: 0, attempt: 1 })
          : failed("not-posted", pickupMismatch(target));
      if (!isPullTarget(target))
        return failed("not-posted", pullMismatch(draft.stage, target));
      if (draft.stage === "drive") return claimDrive(target, draft, rule);
      return post(target, draft, 1, rule);
    },
    check,
    end,
    async release(target, own, within) {
      if (!isPullTarget(target)) return ok(undefined);
      const r = await withdraw({ repo: target.repo }, own, within ?? deadline);
      note("release", named(target), r.ok);
      return r.ok
        ? ok(undefined)
        : failed(
            r.failure.code === "not-found" ? "not-found" : "not-released",
            r.failure.reason,
          );
    },
    async budget() {
      const read = await readBudget(deadline);
      note("budget", "the forge", read.ok);
      return read;
    },
  };
}
