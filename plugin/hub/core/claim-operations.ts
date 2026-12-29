/**
 * The storage operations of the hub's claims, leases and quarantine
 * ([design/control-plane.md § Claims and leases](../../../design/control-plane.md#claims-and-leases)).
 *
 * A claim sits in its repository's partition, one row per stage and
 * target; the free slots a host declared sit in that host's partition; the
 * quarantine sits in the directory. Every change is one conditional
 * statement, or several committed together in one partition: a grant takes
 * the row only where it is ended or its lease and the drain margin after it
 * passed, a renewal or an end moves it only where it names the host and
 * attempt and has no end, and a slot is taken only while one is free.
 */
import { operation } from "./storage.ts";

/** How long a granted or renewed lease lasts. */
export const LEASE_MS = 300_000;
/** How long after a lease passes its work stays with its holder, so the holder stops before another host starts. */
export const DRAIN_MS = 60_000;
/** How long the hub grants no new claim after it starts on a new or restored database: one lease and its drain margin. */
export const QUARANTINE_MS = LEASE_MS + DRAIN_MS;

/**
 * The highest attempt a claim takes. A host may ask for an attempt past the
 * latest, as the forge numbers a drive's launches; the bound keeps one
 * request from numbering a target past every later grant. A target whose
 * latest attempt is the highest is granted no more.
 */
export const MAX_ATTEMPT = 1_000_000;

/** The launch metadata of a claim a `hello` restored: it took no slot, so its end gives none back. */
export const REPLAYED_CLAIM = '{"replayed":true}';

/** The stages a claim is made for: a pull request's drive or follow-up, or a tracker item's pickup. */
export const CLAIM_STAGES = ["drive", "followup", "pickup"] as const;
export type ClaimStage = (typeof CLAIM_STAGES)[number];

/** Why the hub's quarantine began. */
export type QuarantineReason = "new-database" | "restored";

/** The claim on one target, as the hub holds it. */
export interface ClaimRow {
  readonly attempt: number;
  readonly host: string;
  /** The launch metadata the host sent with its claim, as JSON text. */
  readonly claim: string;
  readonly grantedAt: number;
  readonly leaseUntil: number;
  readonly endedAt: number | null;
  /** The end the host wrote onto its claim, as JSON text; null while it has none. */
  readonly end: string | null;
}

/** Where a claim is: its stage and its target in the partition (`pull:<n>` or `item:<key>`). */
export interface ClaimKey {
  readonly stage: ClaimStage;
  readonly target: string;
}

/** A claim of one attempt by one host. */
export interface HeldKey extends ClaimKey {
  readonly host: string;
  readonly attempt: number;
}

/**
 * Grants the claim on `target` to `host`, where it has no row, or its row
 * is ended or its lease passed `drainMs` ago or longer: the attempt after
 * the latest, or `attempt` when that is later. A row that holds answers
 * its holder.
 */
export const grantClaim = operation<
  ClaimKey & {
    readonly host: string;
    readonly claim: string;
    readonly now: number;
    readonly leaseMs: number;
    readonly drainMs: number;
    /** The attempt the host asks for at the least, as the forge numbers its launches. */
    readonly attempt?: number;
  },
  | {
      readonly granted: true;
      readonly attempt: number;
      readonly leaseUntil: number;
    }
  | { readonly granted: false; readonly holder: ClaimRow }
>("grantClaim", "change");

/** The claim on `target`, or null where none was granted. */
export const readClaim = operation<ClaimKey, ClaimRow | null>(
  "readClaim",
  "read",
);

/**
 * Moves the lease of `host`'s claim at `attempt` to `leaseUntil`, where the
 * row still names both and has no end; answers the lease it ended up with,
 * never an earlier one than it already held, or null where the row did not
 * move.
 */
export const renewClaim = operation<
  HeldKey & { readonly leaseUntil: number },
  number | null
>("renewClaim", "change");

/**
 * Writes `end` onto `host`'s claim at `attempt`, where the row still names
 * both and has no end; answers when the ended claim was granted.
 */
export const endClaim = operation<
  HeldKey & { readonly end: string; readonly now: number },
  { readonly grantedAt: number; readonly claim: string } | null
>("endClaim", "change");

/**
 * Restores `host`'s claim at `attempt` from its `hello`: where no row is;
 * where the row names `host` at that attempt with no end; or where the row
 * is an earlier attempt that is the host's own, ended, or past its lease
 * and drain margin. A row another host holds, or a later attempt, keeps it.
 */
export const restoreClaim = operation<
  HeldKey & {
    readonly claim: string;
    readonly now: number;
    readonly leaseUntil: number;
    readonly drainMs: number;
  },
  boolean
>("restoreClaim", "change");

/** Sets the free claim slots a host declared in its `hello`, none of them taken. */
export const declareSlots = operation<
  { readonly declared: number; readonly now: number },
  null
>("declareSlots", "change");

/**
 * Takes one of the host's free claim slots, where one is free: answers the
 * declaration the slot was taken under, which `returnSlot` names; null when
 * none is (or none was declared).
 */
export const takeSlot = operation<
  Record<string, never>,
  { readonly declaredAt: number } | null
>("takeSlot", "change");

/**
 * Gives a slot back to the host: one a grant took and did not use, or one
 * an ended claim held. The reservation is named the way its caller knows
 * it, and gives back only a slot its declaration still counts:
 *
 * - `declaration`, the one `takeSlot` answered: a grant that took its
 *   slot under a declaration a later `hello` replaced gives none back,
 *   since the new declaration started the count again.
 * - `grantedAt`, the grant time an ended claim names: a claim granted
 *   before the latest declaration gives none back, nor one granted in the
 *   same millisecond as a `hello`.
 */
export const returnSlot = operation<
  { readonly declaration: number } | { readonly grantedAt: number },
  boolean
>("returnSlot", "change");

/**
 * The incarnations a host's reports were acknowledged under, in that host's
 * partition (`hub_report_checkpoints`), at most `limit` of them.
 */
export const knownIncarnations = operation<
  { readonly limit: number },
  string[]
>("knownIncarnations", "read");

/** The hub's quarantine, as it was recorded. */
export interface QuarantineRow {
  readonly reason: QuarantineReason;
  readonly startedAt: number;
  readonly until: number;
}

/**
 * Records the quarantine where none is recorded: `restored` where the
 * directory holds the hub's identity (a copy of the enrollment backup, whose
 * claims may predate grants made since), else `new-database`. Answers the
 * recorded row and whether this call began it.
 */
export const startQuarantine = operation<
  { readonly now: number; readonly quarantineMs: number },
  QuarantineRow & { readonly started: boolean }
>("startQuarantine", "change");

/** The hub's quarantine, or null before it was ever recorded. */
export const readQuarantine = operation<
  Record<string, never>,
  QuarantineRow | null
>("readQuarantine", "read");
