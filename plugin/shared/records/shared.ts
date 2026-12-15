/**
 * Shared records: what a dispatching host publishes so that another host
 * dispatching the same repository can read it. A host keeps its launch
 * records, follow-up outcomes, walls and notification suppressions in its own
 * database, which no other host reads; what a second host needs to know is
 * who holds a launch and how it ended, and that travels here.
 *
 * The interface is the medium's whole surface for a dispatcher: claim a
 * launch, re-check the claim before an act, write the launch's end onto its
 * own claim, list the claims and their ends for a pull request or a
 * repository, and release a claim. Every method returns an `Outcome`
 * ([ADR-0012](../../../docs/adr/ADR-0012-failures-as-values.md)). The forge
 * is its first implementation (`shared-forge.ts`); a small control-plane
 * service joins behind the same interface when
 * [ADR-0013](../../../docs/adr/ADR-0013-records-not-a-daemon.md)'s conditions
 * for reopening hold.
 *
 * Two stages publish a claim on the forge today: a drive's launch (a re-arm, a
 * re-drive, an arm, a takeover), and a merge's follow-up, whose claim is the
 * follow-up marker. A pickup work key (`stage: "pickup"`, `{ repo, item }`) is
 * modeled here too for opt-in multi-host coordination; a single-host repository
 * (and the forge medium) publishes no pickup claim here and pays zero extra
 * reads or writes, keeping the item's own tracker claim in `do-item` as the
 * fence.
 *
 * A drive's claims on one pull request are numbered by attempt: each new
 * launch claims the attempt after the latest, and of the claims the rule
 * weighs on one attempt the earliest wins. The latest attempt's winner is the
 * current claim; while it has no end, it holds the pull request's launches
 * for every host. A takeover alone may claim past a current claim with no
 * end, since the driver it replaces is wedged by definition. A claim whose
 * author's repository permission no credential can ever read is weighed like
 * a trusted one (`weighedClaim`), so it fences its attempt for every host.
 *
 * What these records are, and are not:
 *
 * - **They coordinate launches; they never authorize an act a person takes.**
 *   A claim says which host started a stage and how it ended, so no host
 *   starts it twice. Nothing reads a claim as leave to merge, to close an
 *   item or to skip a review, as the dispatch board's merge never rests on a
 *   drive's ledger alone.
 * - **The medium may offer no conditional create.** The forge has none for a
 *   comment, and its listing can lag behind a post. A claim is therefore read
 *   back after it is posted, again a bounded number of times while the
 *   listing does not show it, and re-checked before each act it guards; two
 *   hosts whose read-backs each lag past the other's claim can still both
 *   read themselves the holder of one launch. The backstop is the stage's own
 *   refusal: the drive's lock and its ledger's claim refuse a second driver,
 *   `do-item`'s claim refuses an item already taken, and a follow-up stops
 *   before its next act on an earlier marker.
 */
import type { ReportCause, ReportWriter } from "../closing-report.ts";
import type { Outcome } from "../outcome.ts";
import type { TickOutcome } from "./followup-values.ts";
import type { Writer } from "./writer.ts";

/**
 * Where the records another host reads are shared (`records.shared`): the
 * forge alone, or the hub in front of the forge (`hub`), whose grant comes
 * before each forge claim while the forge's claim stays the fence.
 */
export const SHARED_MEDIA = ["forge", "hub"] as const;
export type SharedMedium = (typeof SHARED_MEDIA)[number];

/** Whether `value` is a shared-records medium this version knows. */
export function isSharedMedium(value: unknown): value is SharedMedium {
  return (SHARED_MEDIA as readonly unknown[]).includes(value);
}

/** Pull-request stages that publish forge claim comments. */
export type ForgeSharedStage = "drive" | "followup";

/** The stages that publish a claim here (`"pickup"` is opt-in for multi-host repositories). */
export type SharedStage = ForgeSharedStage | "pickup";

/** A pull-request target of a shared record (`drive` or `followup`). */
export interface PullSharedTarget {
  /** `owner/name`, or `{owner}/{repo}` for the checkout's own repository. */
  repo: string;
  pr: number;
}

/** A pickup work-key target of a shared record (`pickup`): repository and tracker item key. */
export interface PickupSharedTarget {
  /** `owner/name`, or `{owner}/{repo}` for the checkout's own repository. */
  repo: string;
  /** Tracker item work key (e.g. `ENG-42`, `#3216`, `PROJ-12`). */
  item: string;
}

/** Where a claim is made: a pull request of a repository, or a tracker item work key for a pickup. */
export type SharedTarget = PullSharedTarget | PickupSharedTarget;

/** Whether `target` names a pull request (`{ repo, pr }`). */
export function isPullTarget(target: SharedTarget): target is PullSharedTarget {
  return "pr" in target;
}

/** Whether `target` names a pickup work key (`{ repo, item }`). */
export function isPickupTarget(
  target: SharedTarget,
): target is PickupSharedTarget {
  return "item" in target;
}

/** Human-readable name for a shared target, as `SharedOp.target` records it. */
export function sharedTargetName(target: SharedTarget): string {
  return isPullTarget(target) ? `PR #${target.pr}` : `item ${target.item}`;
}

/** How a launch ended, written onto its own claim by the host that made it. */
export type LaunchEnd =
  | {
      state: "ended";
      at: string;
      /** The stage's exit; `null` when it ended on a signal or has none (a follow-up a person ran). */
      exit: number | null;
      /** A follow-up's answer: `done`, or `failed` when its pass ended without recording done. */
      outcome: TickOutcome | null;
      /**
       * Who wrote the run's closing report (`shared/closing-report.ts`),
       * `none` when it left none; never the report's own text, since the
       * claim lives where others read it. Absent on older ends.
       */
      by?: ReportWriter;
      /** Release tags a non-owner follow-up hands to the repository owner. */
      releaseTags?: string[];
      /** The report's cause, when it named one. */
      cause?: ReportCause;
    }
  | {
      state: "died";
      at: string;
      reason: string;
      /** False only with durable evidence that the reservation never executed. Absent on older ends. */
      executed?: false;
    };

/** What a claim says. */
export interface ClaimSays {
  /** Pull request number for `drive` and `followup`; `null` for a `pickup` work-key claim. */
  pr: number | null;
  /** Tracker item work key for a `pickup` claim; absent for pull-request claims. */
  item?: string;
  /** The attempt it claims: a drive's attempt number; a follow-up or pickup has one claim, attempt 1. */
  attempt: number;
  /** When it was made; a claim in an earlier form may carry none (`""`). */
  at: string;
  /** `tick`: a dispatcher made it for its launch record; `manual`: a person's run did. */
  run: "tick" | "manual";
  action: "rearm" | "takeover" | "followup" | "pickup";
  /** The claiming host's launch record; `null` for a person's run. */
  record: string | null;
  /** The claiming host, as its claims name it; `null` where the claim names none. */
  host: string | null;
  /** Whether the claiming host owns the repository's board, notifications and history rows; `null` where it does not say. */
  owner: boolean | null;
  /** For a drive: the ledger facts its launch acted on. */
  facts: string | null;
  /** For a re-drive: the change it acts on, which is re-driven once. */
  change: string | null;
  /** For a re-drive: the changes an earlier launch of the same record acted on, which are not re-driven either. */
  earlier?: string[];
  /** For a re-drive of a drive that stopped on a conflict with its base. */
  conflictStop: boolean;
  /** How the launch ended; `null` while it has not, as far as its host has written. */
  end: LaunchEnd | null;
  /** Read in a form written before this one. */
  legacy: boolean;
}

/** One claim as the medium lists it. */
export interface SharedClaim {
  /** Its address on the medium; on the forge, the comment's id, the lower the earlier. */
  id: number;
  stage: SharedStage;
  login: string;
  createdAt: string;
  /** Written by the caller's own login, or by an author the medium vouches for. */
  trusted: boolean;
  /** The medium could not determine whether the author has repository write access. */
  authorityUnverified?: boolean;
  /** What it says, or why it does not read. */
  says: Outcome<ClaimSays, "unreadable">;
}

/** Fields common to pull-request and pickup launch drafts. */
interface BaseLaunchDraft {
  run: "tick" | "manual";
  /** The claiming host's launch record; `null` for a person's run. */
  record: string | null;
  /** The claiming host, as its claims name it; `null` for a person's run. */
  host: string | null;
  owner: boolean | null;
  facts?: string | null;
  change?: string | null;
  earlier?: string[];
  conflictStop?: boolean;
  /** A replay of a launch record already made: a takeover then stands behind a later claim of another's instead of claiming past it. */
  replay?: boolean;
  /** The exits that mean a driver refused to run beside another: a current claim of another launch that ended on one, on the draft's own facts, answers it. */
  refusals?: readonly number[];
  /** An explicit request represented in the facts is spent by a launch that counted as an attempt. */
  onceOnFacts?: true;
  writer: Writer;
}

/** A pull-request launch to claim (`drive` or `followup`). */
export interface PullLaunchDraft extends BaseLaunchDraft {
  stage: ForgeSharedStage;
  pr: number;
  action: "rearm" | "takeover" | "followup";
}

/** A pickup work-key launch to claim (`pickup`, opt-in for multi-host repositories). */
export interface PickupLaunchDraft extends BaseLaunchDraft {
  stage: "pickup";
  /** Tracker item work key (e.g. `ENG-42`, `#3216`, `PROJ-12`). */
  item: string;
  pr?: null;
  action: "pickup";
}

/** A launch to claim. */
export type LaunchDraft = PullLaunchDraft | PickupLaunchDraft;

/** The read-back's settings: how many more reads while the listing lags, how far apart. */
export interface ReadBackRule {
  retries?: number;
  delayMs?: number;
  /** A shorter deadline for this claim's publication and its read-back calls. */
  timeoutSec?: number;
}

/**
 * How a claim came out. `holds`: the caller's claim wins its launch. `held`:
 * a current claim with no end held the launch, so nothing was posted. Every
 * other answer posted a claim (`id`) that the caller does not hold and
 * releases: `earlier`, a claim made first won; `missing`, the read-back never
 * listed it; `altered`, it no longer reads as posted; `unreadable`, the
 * read-back failed. `done` is a person's follow-up claim already marked done
 * before its read-back ended, which is kept as the completion it records.
 */
export type ClaimAnswer =
  | { kind: "holds"; id: number; attempt: number }
  | { kind: "held"; by: SharedClaim }
  | { kind: "earlier"; id: number; by: SharedClaim }
  | { kind: "missing"; id: number; reason: string }
  | { kind: "altered"; id: number; reason: string }
  | { kind: "unreadable"; id: number; reason: string }
  | { kind: "done"; id: number };

/** Why a claim could not be made: the claims did not read, or the post was refused or not named. */
export type ClaimCode = "unreadable" | "not-posted" | "no-claim-id";

/** How the caller's claim stands at a re-check: it holds, another claim won (`winner`), or the caller holds nothing (`reason`). */
export interface CheckAnswer {
  verdict: "holds" | "lost-to" | "lost";
  own: SharedClaim | null;
  winner: SharedClaim | null;
  reason: string;
}

/** One read or write a host made through the interface, for its receipt. */
export interface SharedOp {
  op: "list" | "claim" | "check" | "end" | "release" | "budget" | "renew";
  /** What it was about: `PR #<n>`, `item <key>`, or the repository. */
  target: string;
  ok: boolean;
  /**
   * For the `hub` medium: `hub` for a call the hub answered, `fallback` for
   * one the host made on the forge alone because the hub did not answer in
   * this tick. Absent on the forge's own reads and writes.
   */
  via?: "hub" | "fallback";
}

/** What is left of the medium's budget, as the medium reports it. */
export interface SharedBudget {
  remaining: number;
  limit: number;
  /** When it is refilled. */
  resetAt: string;
}

/** The interface a dispatcher reads and writes shared records through. */
export interface SharedRecords {
  /** The medium, as the machine file's `records.shared` names it. */
  readonly medium: SharedMedium;
  /** Every claim of `stage` on the pull request, trusted or not, earliest first. */
  list(
    target: SharedTarget,
    stage: SharedStage,
  ): Promise<Outcome<SharedClaim[], "unreadable">>;
  /** Every claim of `stage` on each of `prs`, by pull request; a pull request whose claims do not read carries why. */
  listRepository(
    repo: string,
    prs: readonly number[],
    stage: SharedStage,
  ): Promise<Map<number, Outcome<SharedClaim[], "unreadable">>>;
  /** Claim a launch, and read the claim back. */
  claim(
    target: SharedTarget,
    draft: LaunchDraft,
    rule?: ReadBackRule,
  ): Promise<Outcome<ClaimAnswer, ClaimCode>>;
  /** The re-read before an act the claim `own` guards. */
  check(
    target: SharedTarget,
    stage: SharedStage,
    own: number,
  ): Promise<Outcome<CheckAnswer, "unreadable">>;
  /** Write how a launch ended onto the caller's own claim `own`; `host` names the caller on a follow-up marker written before markers named their host. */
  end(
    target: SharedTarget,
    stage: SharedStage,
    own: number,
    end: LaunchEnd,
    host?: string,
    admission?: {
      /** Recheck a caller's permission after reading the claim, immediately before amending it. */
      beforeWrite: () => Promise<Outcome<void, "admission-refused">>;
      timeoutSec: number;
    },
  ): Promise<
    Outcome<
      void,
      "unreadable" | "not-own" | "not-written" | "admission-refused"
    >
  >;
  /** Withdraw the caller's own claim `own`. */
  release(
    target: SharedTarget,
    own: number,
    /** This call's own deadline, where the records' is not the caller's. */
    within?: { timeoutSec: number },
  ): Promise<Outcome<void, "not-released" | "not-found">>;
  /** What is left of the medium's budget. */
  budget(): Promise<Outcome<SharedBudget, "unreadable">>;
}

/**
 * The login a claim carries when the hub, not a forge comment, holds the
 * launch: a `held` answer of the `hub` medium, whose `id` is 0 and whose
 * `says.host` names the host the hub granted it to.
 */
export const HUB_HOLDER = "jig-hub";

/** The host the hub granted a launch to, when `claim` is a hub's `held` answer; `null` for a forge claim. */
export function hubHolder(claim: SharedClaim): string | null {
  if (claim.id !== 0 || claim.login !== HUB_HOLDER || !claim.says.ok)
    return null;
  return claim.says.value.host ?? "another host";
}

/** A claim that reads, with what it says. */
export type ReadClaim = SharedClaim & { says: { ok: true; value: ClaimSays } };

/** The fields of a listed claim that decide whether the rule weighs it. */
export interface ClaimWeight {
  /** Written by the caller's own login, or by an author the medium vouches for. */
  trusted: boolean;
  /** The medium could not determine whether the author has repository write access. */
  authorityUnverified?: boolean;
}

/**
 * Whether the rule weighs a listed claim: one whose author the medium
 * vouches for, or one whose author's repository permission no credential
 * can ever read (a GitHub App bot's). An unverified authority is never
 * weighed as absent, since that would let another credential post and then
 * act on the key and generation the claim names while its owner still
 * holds them. It fences them exactly as a trusted claim does; a takeover
 * past the wedged driver it replaces, or a person, is the bounded way to
 * reconcile it. Only the caller's own claim is weighed for its own act
 * (`readsAsPosted`), so this never makes another credential's claim the
 * caller's own.
 */
export function weighedClaim(c: ClaimWeight): boolean {
  return c.trusted || c.authorityUnverified === true;
}

/** The claims the rule weighs that read, earliest first. */
export function readable(claims: readonly SharedClaim[]): ReadClaim[] {
  return claims.filter((c): c is ReadClaim => weighedClaim(c) && c.says.ok);
}

/** The trusted claims that do not read: each holds what it claims until a person settles it. */
export function unreadable(claims: readonly SharedClaim[]): SharedClaim[] {
  return claims.filter((c) => c.trusted && !c.says.ok);
}

/**
 * The winner of each attempt: of the claims the rule weighs on one attempt,
 * the earliest. Earliest attempt first.
 */
export function winners(claims: readonly SharedClaim[]): ReadClaim[] {
  const won = new Map<number, ReadClaim>();
  for (const c of readable(claims).sort((a, b) => a.id - b.id)) {
    const attempt = c.says.value.attempt;
    if (!won.has(attempt)) won.set(attempt, c);
  }
  return [...won.values()].sort(
    (a, b) => a.says.value.attempt - b.says.value.attempt,
  );
}

/** The current claim: the latest attempt's winner; `null` when there is none. */
export function current(claims: readonly SharedClaim[]): ReadClaim | null {
  return winners(claims).at(-1) ?? null;
}

/**
 * The attempt a new launch claims: the one after the latest any claim that
 * reads names. An app bot's attempt is counted too (`weighedClaim`), so a
 * competing launch takes the one after it rather than colliding with an
 * attempt it cannot see.
 */
export function nextAttempt(claims: readonly SharedClaim[]): number {
  const counted = claims.flatMap((c) =>
    c.says.ok && weighedClaim(c) ? [c.says.value.attempt] : [],
  );
  return Math.max(0, ...counted) + 1;
}

/** Whether a refusal still applies to the change a re-drive targets. Older launches may name only the ledger. */
export function sameRefusedChange(
  earlier: string | null | undefined,
  current: string | null | undefined,
): boolean {
  return earlier == null || current == null || earlier === current;
}

/** Every change a claim's re-drive acted on: the one it names now and the ones a replay moved on from. */
export function changesOf(says: ClaimSays): string[] {
  return [
    ...(says.change === null ? [] : [says.change]),
    ...(says.earlier ?? []),
  ];
}

/** Whether a claim's launch has no end yet, as its host has written. */
export function open(claim: ReadClaim): boolean {
  return claim.says.value.end === null;
}
