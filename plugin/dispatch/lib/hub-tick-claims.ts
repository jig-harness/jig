/**
 * A dispatcher tick's hub claims, for `records.shared: hub`
 * ([design/control-plane.md § Claims and leases](../../../design/control-plane.md#claims-and-leases)):
 * what its `hello` declares and replays, the claim session the tick's shared
 * records ask through, and the renewal that session makes first.
 */
import { CLAIMS_CAPABILITY } from "../../hub/core/claim-wire.ts";
import {
  type HubCallBudget,
  type HubClaims,
  hubCaller,
  hubClaims,
} from "../../hub/host/claim-session.ts";
import {
  type AnsweredClaim,
  type RecordJudge,
  type RecordState,
  type RenewSummary,
  renewHeld,
  replayed,
  settleReplay,
} from "../../hub/host/renew.ts";
import { heldLeases, keepReplayDue } from "../../hub/host/leases.ts";
import { isMapping } from "../../shared/config-layers.ts";
import { log } from "../../shared/log.ts";
import type { SharedStage } from "../../shared/records/shared.ts";
import { currentMs } from "../../shared/time.ts";
import type { TickReceipt } from "../receipts.ts";
import type { ReadRecord } from "./launches.ts";
import type { MachineConfig, MachineHub } from "./machine-config.ts";

/** The tick's hub claim session and what it serves. */
export interface TickClaims {
  claims: HubClaims;
  root: string;
  /** The hub this host enrolled with (the pinned fingerprint), which keys its lease book. */
  fingerprint: string;
  /** Whether the hub serves `repo` for this host, as `hello` answered. */
  serves(repo: string): boolean;
}

/**
 * How each launch record stands as the tick read them, for its hub grants:
 * one that ended or died ends its grant; one the tick did not read keeps it
 * for `graceMs` (the machine file's `unclaimed_after`), since a launch
 * another tick is starting writes its record after it took its grant.
 */
function recordJudge(
  records: readonly ReadRecord[],
  graceMs: number,
): RecordJudge {
  const states = new Map<string, RecordState>(
    records.map((r) => [
      r.record.id,
      r.state.kind === "ended" || r.state.kind === "died" ? "ended" : "running",
    ]),
  );
  return {
    state: (record) => states.get(record) ?? "unknown",
    graceMs,
    now: currentMs(),
  };
}

/**
 * The claims this host may be granted in one tick, which its `hello`
 * declares as its free slots: the workspaces a tick may open, the
 * follow-ups' own lane's among them.
 */
function freeSlots(machine: MachineConfig): number {
  return Math.min(1_000, machine.opensPerTick + machine.followupOpensPerTick);
}

/** What a tick's `hello` adds for `records.shared: hub`, and the judge of its leases; nothing on the forge medium. */
export function helloClaims(
  machine: MachineConfig,
  root: string,
  returning: boolean,
  launches: readonly ReadRecord[],
  applying = true,
): { fields: Record<string, unknown>; judge: RecordJudge | null } {
  if (machine.sharedRecords !== "hub" || machine.hub === undefined)
    return { fields: {}, judge: null };
  const judge = recordJudge(launches, machine.unclaimedAfterMs);
  // A preview declares no slots and replays nothing: both are writes.
  if (!applying) return { fields: {}, judge };
  const fingerprint = machine.hub.fingerprint;
  // A recovery cycle an earlier `hello` did not answer, or whose hub lost
  // its state, replays the rest of the book after the first one.
  const due = heldLeases(root, fingerprint).some(
    (lease) => lease.replayDue === true,
  );
  const replay =
    returning || due
      ? replayed(root, judge, fingerprint)
      : { claims: [], unsent: [] };
  // The candidates beyond this cycle's page are kept out of the renewal
  // until a `hello` answers them, so no reply is answered lost unseen.
  for (const lease of replay.unsent) keepReplayDue(root, lease);
  return {
    judge,
    fields: {
      slots: freeSlots(machine),
      ...(replay.claims.length === 0 ? {} : { claims: replay.claims }),
    },
  };
}

/**
 * The tick's claim session, once a `hello` answered with claims: its first
 * act renews the leases held and ends those of launches that have ended.
 * Neither on the forge medium or from a hub that serves no claims.
 */
export async function startClaims(
  asked: ReturnType<typeof helloClaims>,
  hello: {
    capabilities: string[];
    repositories: string[];
    /** Whether the hub knew this host's incarnation: a hub that lost its state replays the rest of the book. */
    knownIncarnation: boolean;
    /** What it made of each claim this `hello` replayed. */
    claims?: readonly AnsweredClaim[];
  },
  session: {
    target: MachineHub;
    credential: string;
    root: string;
    budget: HubCallBudget;
    stop: (code: string) => void;
    /** The tick's bound signal, which ends the session's calls with the tick. */
    signal?: AbortSignal | undefined;
  },
): Promise<{ claims?: TickClaims; renewal?: RenewSummary }> {
  const judge = asked.judge;
  if (judge === null || !hello.capabilities.includes(CLAIMS_CAPABILITY))
    return {};
  const claims = hubClaims(
    hubCaller(session.target, session.credential),
    session.budget,
    (code, reason) => {
      log.warn(
        "the hub's claims did not answer, so this tick claims on the forge and the tracker alone",
        { code, reason },
      );
      // A spent budget stops this session's claims, not the hub: the next
      // tick's own budget asks it again.
      if (code !== "tick-budget") session.stop(code);
    },
    session.signal,
  );
  const served = new Set(hello.repositories.map((repo) => repo.toLowerCase()));
  // Settle the claims the `hello` answered first: a claim it did not settle
  // is kept out of the renewal, and a hub that lost its state leaves the
  // rest of the book for a later cycle rather than at this renewal's mercy.
  settleReplay(
    session.root,
    hello.knownIncarnation,
    hello.claims ?? [],
    session.target.fingerprint,
  );
  const renewal = await renewHeld(
    claims,
    session.root,
    judge,
    session.target.fingerprint,
  );
  return {
    claims: {
      claims,
      root: session.root,
      fingerprint: session.target.fingerprint,
      serves: (repo) => served.has(repo.toLowerCase()),
    },
    renewal,
  };
}

const CLAIM_STAGES: readonly SharedStage[] = ["drive", "followup", "pickup"];

/** What a `hello` answered for each claim it replayed; null where one does not read. */
export function answeredClaims(value: unknown): AnsweredClaim[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const claims: AnsweredClaim[] = [];
  for (const entry of value) {
    if (!isMapping(entry)) return null;
    const { repository, stage, pr, item, attempt, outcome } = entry;
    if (
      typeof repository !== "string" ||
      !(CLAIM_STAGES as readonly unknown[]).includes(stage) ||
      typeof attempt !== "number" ||
      !Number.isSafeInteger(attempt) ||
      attempt < 1 ||
      typeof outcome !== "string"
    )
      return null;
    claims.push({
      repository,
      stage: stage as SharedStage,
      attempt,
      outcome,
      ...(typeof pr === "number" ? { pr } : {}),
      ...(typeof item === "string" ? { item } : {}),
    });
  }
  return claims;
}

/** Put the tick's renewal on its receipt when it did anything. */
export function noteRenewal(
  receipt: TickReceipt | undefined,
  renewal: RenewSummary | undefined,
): void {
  if (receipt === undefined || renewal === undefined) return;
  const moved =
    renewal.renewed + renewal.lost + renewal.ended + renewal.unsettled > 0;
  if (moved || renewal.unreachable !== undefined) receipt.hubClaims = renewal;
}
