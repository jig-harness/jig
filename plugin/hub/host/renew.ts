/**
 * The host's side of its hub leases between launches
 * ([design/control-plane.md § Claims and leases](../../../design/control-plane.md#claims-and-leases)):
 * one batched `renew` of every lease it still holds, at each dispatcher
 * tick and each change-probe cycle, so a 5-minute lease survives four missed
 * renewals; the end of each grant whose launch record has ended or gone;
 * and the claims the first `hello` after an outage replays, a page of
 * `REPLAY_LIMIT` at a time.
 *
 * A replay is the forge's own claim, so only a pull request's stage is
 * replayed: a pickup's tracker claim names no host the hub's world view can
 * attribute, so a pickup's grant is renewed but never replayed, and lapses
 * after a hub that lost its state.
 *
 * A host that holds no lease makes no call.
 */
import type { SharedStage } from "../../shared/records/shared.ts";
import type { HubClaims, HubLease } from "./claim-session.ts";
import {
  dropLease,
  type HeldLease,
  heldLeases,
  keepReplayDue,
  markReplayed,
} from "./leases.ts";

/** The most claims one `hello` replays (`plugin/hub/core/claim-wire.ts`). */
const REPLAY_LIMIT = 100;

/**
 * How a launch record stands, as the tick read the records: `running` (or
 * waiting to), `ended`, or `unknown` when the tick read no such record (a
 * launch another tick writes meanwhile, one that never started, one pruned).
 */
export type RecordState = "running" | "ended" | "unknown";

/** Judges a lease's launch record, with how long a launch may take to write its record. */
export interface RecordJudge {
  state(record: string): RecordState;
  /** How long after its grant a lease whose record the tick never read is still kept (milliseconds). */
  graceMs: number;
  now: number;
}

/** What one renewal cycle did, for the tick's receipt. */
export interface RenewSummary {
  renewed: number;
  /** Leases the hub no longer held for this host, or could no longer end, forgotten. */
  lost: number;
  /** Grants the hub ended because their launch record has ended or gone. */
  ended: number;
  /** Leases kept for the next cycle: the hub answered with a failure of its own (busy, unavailable), or a recovery cycle has not replayed them yet. */
  unsettled: number;
  /** Why the hub did not answer the cycle, which then renewed nothing more. */
  unreachable?: string;
}

/** Whether `lease`'s launch has ended, or never wrote its record within the grace. */
function finished(lease: HeldLease, judge: RecordJudge | undefined): boolean {
  if (judge === undefined || lease.record === null) return false;
  const state = judge.state(lease.record);
  return (
    state === "ended" ||
    (state === "unknown" && judge.now - lease.at > judge.graceMs)
  );
}

/**
 * Renew every lease `root`'s book holds through `hub`, ending first the
 * grants of the launches `judge` says have ended (the change probe, which
 * reads no launch records, renews them all). A lease the hub answers lost is
 * forgotten; one whose renewal did not settle is kept for the next cycle,
 * and so is one a recovery cycle has not replayed yet.
 */
export async function renewHeld(
  hub: HubClaims,
  root: string,
  judge?: RecordJudge,
  fingerprint?: string,
): Promise<RenewSummary> {
  const summary: RenewSummary = {
    renewed: 0,
    lost: 0,
    ended: 0,
    unsettled: 0,
  };
  const leases = heldLeases(root, fingerprint);
  if (leases.length === 0) return summary;
  const live = await endFinished(hub, root, leases, judge, summary);
  return live === null ? summary : renewLive(hub, root, live, summary);
}

/**
 * End the grants of the launches `judge` saw end, and keep the rest for the
 * renewal; `null` once the hub stops answering.
 */
async function endFinished(
  hub: HubClaims,
  root: string,
  leases: readonly HeldLease[],
  judge: RecordJudge | undefined,
  summary: RenewSummary,
): Promise<HeldLease[] | null> {
  const live: HeldLease[] = [];
  for (const lease of leases) {
    // A lease kept for a recovery cycle is renewed only after a `hello`
    // answered it: the hub's `lost` is about its lost state, not a claim
    // it no longer holds.
    if (lease.replayDue === true) {
      summary.unsettled++;
      continue;
    }
    if (!finished(lease, judge)) {
      live.push(lease);
      continue;
    }
    if (!(await endGrant(hub, root, lease, summary))) return null;
  }
  return live;
}

/** End one grant; false once the hub stops answering, which ends the cycle. */
async function endGrant(
  hub: HubClaims,
  root: string,
  lease: HeldLease,
  summary: RenewSummary,
): Promise<boolean> {
  const ended = await hub.end(lease, { state: "ended" });
  if (ended.kind === "unreachable") {
    summary.unreachable = ended.reason;
    return false;
  }
  // A scope refusal is about this lease alone: the hub serves no claim for
  // its repository any more, so the whole session is not down.
  dropLease(root, lease);
  if (ended.kind === "ended") summary.ended++;
  else summary.lost++;
  return true;
}

/** Apply the hub's renewal: a lease it lost is forgotten, one it did not settle kept. */
async function renewLive(
  hub: HubClaims,
  root: string,
  live: readonly HeldLease[],
  summary: RenewSummary,
): Promise<RenewSummary> {
  const answer = await hub.renew(live);
  if (answer.unreachable !== undefined)
    summary.unreachable = answer.unreachable;
  for (const [index, lease] of live.entries()) {
    const result = answer.results[index];
    if (result === "renewed") summary.renewed++;
    else if (result === "lost") {
      dropLease(root, lease);
      summary.lost++;
    } else summary.unsettled++;
  }
  return summary;
}

/**
 * The claims a `hello` replays after the hub was unreachable, or for a
 * recovery cycle an earlier `hello` did not answer: every kept lease whose
 * launch still runs and whose stage a replay can back, at most
 * `REPLAY_LIMIT`, the ones no cycle has replayed yet first. The hub
 * restores only those the forge's own claim backs; the rest are answered
 * lost at the next renewal and forgotten.
 */
export function replayed(
  root: string,
  judge?: RecordJudge,
  fingerprint?: string,
): {
  /** The claims the `hello` sends, as the wire names them. */
  claims: Record<string, unknown>[];
  /** The candidates beyond the page, kept for a later cycle and out of the renewal until then. */
  unsent: HeldLease[];
} {
  const live = heldLeases(root, fingerprint).filter(
    (lease) => lease.stage !== "pickup" && !finished(lease, judge),
  );
  // The leases no recovery cycle has replayed go first, so a page of a
  // larger book makes progress with each cycle.
  const ordered = [
    ...live.filter((lease) => lease.replayDue === true),
    ...live.filter((lease) => lease.replayDue !== true),
  ];
  return {
    claims: ordered.slice(0, REPLAY_LIMIT).map(wire),
    unsent: ordered.slice(REPLAY_LIMIT),
  };
}

function wire(lease: HubLease): Record<string, unknown> {
  return {
    repository: lease.repository,
    stage: lease.stage,
    ...(lease.stage === "pickup" ? { item: lease.item } : { pr: lease.pr }),
    attempt: lease.attempt,
  };
}

/** One claim a `hello` answered, as its replay names it. */
export interface AnsweredClaim {
  readonly repository: string;
  readonly stage: SharedStage;
  readonly pr?: number;
  readonly item?: string;
  readonly attempt: number;
  /** `restored`, `held`, `unbacked`, or a storage failure's code, which the next cycle retries. */
  readonly outcome: string;
}

/** A claim's identity on the wire: its target and attempt. */
function claimKey(claim: {
  repository: string;
  stage: SharedStage;
  pr?: number;
  item?: string;
  attempt: number;
}): string {
  return JSON.stringify([
    claim.repository.toLowerCase(),
    claim.stage,
    claim.pr ?? null,
    claim.item ?? null,
    claim.attempt,
  ]);
}

/** Outcomes a replay is settled by: a storage failure is retried, the rest are terminal. */
const TERMINAL_REPLAY: ReadonlySet<string> = new Set([
  "restored",
  "held",
  "unbacked",
]);

/**
 * Keep the book for the next recovery cycle after a `hello` answered the
 * replay: a claim the hub restored, held or found unbacked is settled, one
 * a storage failure interrupted is retried, and after a hub that lost its
 * state every other live claim waits for a later cycle, so the renewal
 * never erases a grant whose restore was merely interrupted.
 */
export function settleReplay(
  root: string,
  known: boolean,
  answered: readonly AnsweredClaim[],
  fingerprint?: string,
): void {
  const outcomes = new Map<string, string>();
  for (const claim of answered) outcomes.set(claimKey(claim), claim.outcome);
  for (const lease of heldLeases(root, fingerprint)) {
    if (lease.stage === "pickup") continue;
    const outcome = outcomes.get(claimKey(lease));
    if (outcome !== undefined) {
      if (TERMINAL_REPLAY.has(outcome)) markReplayed(root, lease);
      else if (lease.replayDue !== true) keepReplayDue(root, lease);
      continue;
    }
    if (!known && lease.replayDue !== true) keepReplayDue(root, lease);
  }
}
