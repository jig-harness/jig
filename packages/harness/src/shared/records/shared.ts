/**
 * The follow-up marker as a shared record: the claim a follow-up posts on its
 * merged pull request so that no two runs settle the same merge. A marker is
 * one comment on the pull request (`followup-claims.ts`, on the forge through
 * `shared-forge.ts`). A run posts it before it acts, re-reads it before each
 * act outside the pull request, writes its end onto it, and withdraws it when
 * an earlier marker won.
 *
 * Every method returns an `Outcome`
 * ([ADR-0012](../../../docs/adr/ADR-0012-failures-as-values.md)).
 *
 * What these records are, and are not:
 *
 * - **They coordinate follow-ups; they never authorize an act a person takes.**
 *   A marker says which run took the follow-up and whether it ended, so no
 *   run settles a merge twice. Nothing reads one as leave to merge, to close
 *   an item or to skip a review.
 * - **The forge offers no conditional create for a comment.** Its listing can
 *   lag behind a post. A marker is therefore read back after it is posted,
 *   again a bounded number of times while the listing does not show it, and
 *   re-checked before each act it guards; two runs whose read-backs each lag
 *   past the other's marker can still both read themselves the holder. The
 *   backstop is the follow-up's own refusal: it stops before its next act on
 *   an earlier marker.
 */
import type { Outcome } from "../../../../../plugin/shared/outcome.ts";
import type { Writer } from "../../../../../plugin/shared/records/writer.ts";

/** A pull-request target of a shared record. */
export interface PullSharedTarget {
  /** `owner/name`. */
  repo: string;
  pr: number;
}

/** What a follow-up marker says. */
export interface ClaimSays {
  /** Pull request number. */
  pr: number;
  /** When it was made; a marker in an earlier form may carry none (`""`). */
  at: string;
  /** `tick`: a dispatcher made it for its launch record; `manual`: a person's run did. */
  run: "tick" | "manual";
  /** The launch record a tick's marker names; `null` for a person's run. */
  record: string | null;
  /** Whether the follow-up has an end on its marker: a person's run marked done, or a tick's answer written. */
  ended: boolean;
  /** Read in a form written before this one. */
  legacy: boolean;
}

/** One marker as the forge lists it. */
export interface SharedClaim {
  /** The comment's id, the lower the earlier. */
  id: number;
  login: string;
  createdAt: string;
  /** Written by the caller's own login, or by an author the forge vouches for. */
  trusted: boolean;
  /** The forge could not determine whether the author has repository write access. */
  authorityUnverified?: boolean;
  /** What it says, or why it does not read. */
  says: Outcome<ClaimSays, "unreadable">;
}

/** A person's follow-up run to claim. */
export interface ManualDraft {
  pr: number;
  writer: Writer;
}

/** The read-back's settings: how many more reads while the listing lags, how far apart. */
export interface ReadBackRule {
  retries?: number;
  delayMs?: number;
  /** A shorter deadline for this claim's publication and its read-back calls. */
  timeoutSec?: number;
}

/**
 * How a claim came out. `holds`: the caller's marker wins the follow-up.
 * Every other answer posted a marker (`id`) that the caller does not hold and
 * releases: `earlier`, a marker made first won; `missing`, the read-back
 * never listed it; `altered`, it no longer reads as posted; `unreadable`, the
 * read-back failed. `done` is a marker already marked done before its
 * read-back ended, which is kept as the completion it records.
 */
export type ClaimAnswer =
  | { kind: "holds"; id: number }
  | { kind: "earlier"; id: number; by: SharedClaim }
  | { kind: "missing"; id: number; reason: string }
  | { kind: "altered"; id: number; reason: string }
  | { kind: "unreadable"; id: number; reason: string }
  | { kind: "done"; id: number };

/** Why a claim could not be made: the markers did not read, or the post was refused or not named. */
export type ClaimCode = "unreadable" | "not-posted" | "no-claim-id";

/** How the caller's marker stands at a re-check: it holds, another marker won (`winner`), or the caller holds nothing (`reason`). */
export interface CheckAnswer {
  verdict: "holds" | "lost-to" | "lost";
  own: SharedClaim | null;
  winner: SharedClaim | null;
  reason: string;
}

/** The interface a follow-up reads and writes its marker through. */
export interface SharedRecords {
  /** Post a person's marker, and read it back. */
  claim(
    target: PullSharedTarget,
    draft: ManualDraft,
    rule?: ReadBackRule,
  ): Promise<Outcome<ClaimAnswer, ClaimCode>>;
  /** The re-read before an act the marker `own` guards. */
  check(
    target: PullSharedTarget,
    own: number,
  ): Promise<Outcome<CheckAnswer, "unreadable">>;
  /** Mark the caller's own person's marker `own` done. */
  end(
    target: PullSharedTarget,
    own: number,
  ): Promise<Outcome<void, "unreadable" | "not-own" | "not-written">>;
  /** Withdraw the caller's own marker `own`. */
  release(
    target: PullSharedTarget,
    own: number,
  ): Promise<Outcome<void, "not-released" | "not-found">>;
}

/** The fields of a listed marker that decide whether the rule weighs it. */
export interface ClaimWeight {
  /** Written by the caller's own login, or by an author the forge vouches for. */
  trusted: boolean;
  /** The forge could not determine whether the author has repository write access. */
  authorityUnverified?: boolean;
}

/**
 * Whether the rule weighs a listed marker: one whose author the forge
 * vouches for, or one whose author's repository permission no credential
 * can ever read (a GitHub App bot's). An unverified authority is never
 * weighed as absent, since that would let another credential post and then
 * act beside a marker whose owner still holds the follow-up. A person
 * deleting or marking it is the way to reconcile it. Only the caller's own
 * marker is weighed for its own act, so this never makes another
 * credential's marker the caller's own.
 */
export function weighedClaim(c: ClaimWeight): boolean {
  return c.trusted || c.authorityUnverified === true;
}
