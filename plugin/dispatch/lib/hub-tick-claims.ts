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
  type RecordJudge,
  type RecordState,
  type RenewSummary,
  renewHeld,
  replayed,
} from "../../hub/host/renew.ts";
import { log } from "../../shared/log.ts";
import { currentMs } from "../../shared/time.ts";
import type { TickReceipt } from "../receipts.ts";
import type { ReadRecord } from "./launches.ts";
import type { MachineConfig, MachineHub } from "./machine-config.ts";

/** The tick's hub claim session and what it serves. */
export interface TickClaims {
  claims: HubClaims;
  root: string;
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
): { fields: Record<string, unknown>; judge: RecordJudge | null } {
  if (machine.sharedRecords !== "hub") return { fields: {}, judge: null };
  const judge = recordJudge(launches, machine.unclaimedAfterMs);
  const replay = returning ? replayed(root, judge) : [];
  return {
    judge,
    fields: {
      slots: freeSlots(machine),
      ...(replay.length === 0 ? {} : { claims: replay }),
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
  hello: { capabilities: string[]; repositories: string[] },
  session: {
    target: MachineHub;
    credential: string;
    root: string;
    budget: HubCallBudget;
    stop: (code: string) => void;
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
      session.stop(code);
    },
  );
  const served = new Set(hello.repositories.map((repo) => repo.toLowerCase()));
  return {
    claims: {
      claims,
      root: session.root,
      serves: (repo) => served.has(repo.toLowerCase()),
    },
    renewal: await renewHeld(claims, session.root, judge),
  };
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
