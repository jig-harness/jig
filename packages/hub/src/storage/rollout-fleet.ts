// Scope: what the Hub knows of each host during a rollout: what its process
// runs, whether it is there, the work it holds and the switch that holds it.
// The status and every decision read the fleet here, so both see the same.
import {
  packagesOf,
  type RunningSet,
  type Revocation,
  revokedBy,
  standsAt,
  testedAt,
  type Transition,
  type TransitionStep,
} from "@jig/protocol/rolling-upgrade";
import type { InstalledPackages } from "@jig/protocol/rolling-upgrade-host";
import { sql } from "drizzle-orm/sql";
import { first, type Queries, storedInteger } from "./connection.ts";
import {
  readEnrollments,
  type StoredEnrollment,
} from "./enrollment-records.ts";
import { outstandingEffect } from "./records.ts";
import {
  holdsHost,
  readInventory,
  readRevocations,
  readSwitches,
  type RolloutState,
  runningSet,
  type Switch,
} from "./rollout-rows.ts";

/** A dispatcher asks for its feed at least every 30 s while it runs. */
const PRESENT_MS = 120_000;

export interface FleetHost {
  readonly enrollment: StoredEnrollment;
  readonly installed: InstalledPackages | undefined;
  readonly set: RunningSet | undefined;
  /** Whether this host's packages were tested beside this Hub. */
  readonly tested: boolean;
  /** How far the host itself has come: the steps whose packages it runs. */
  readonly steps: readonly TransitionStep[];
  readonly revoked: boolean;
  readonly present: boolean;
  readonly lastContactAtMs: number | undefined;
  /** Attempts and effects that a switch would interrupt. */
  readonly open: number;
  readonly held: Switch | undefined;
}

/** What a host still has under way: attempts that have not ended, a proposal
 * that waits for its owner too, and effects whose outcome is open. */
export function openWork(db: Queries, hostId: string): number {
  const row = first<{ n: bigint }>(
    db,
    sql`SELECT (SELECT count(*) FROM attempt WHERE p='work' AND host_id=${hostId} AND terminal IS NULL)
      + (SELECT count(*) FROM (SELECT * FROM effect WHERE ${outstandingEffect}) AS e JOIN attempt AS a
          ON a.p=e.p AND a.work_id=e.work_id AND a.attempt_no=e.attempt_no
          WHERE a.host_id=${hostId} AND a.terminal IS NOT NULL) AS n`,
  );
  return storedInteger(row?.n, "open work of a host");
}

function hostOf(
  db: Queries,
  enrollment: StoredEnrollment,
  state: RolloutState,
  transition: Transition | undefined,
  revocations: readonly Revocation[],
  held: Switch | undefined,
  lastContactAtMs: number | undefined,
  nowMs: number,
): FleetHost {
  const { hostId } = enrollment;
  const installed = readInventory(db, enrollment)?.installed;
  const set = installed && runningSet(installed, state.hubDigest);
  return {
    enrollment,
    installed,
    set,
    tested: Boolean(set && transition && testedAt(transition, set).length > 0),
    steps: set && transition ? standsAt(transition, set) : [],
    revoked: Boolean(
      set && revokedBy(revocations, { components: packagesOf(set) }),
    ),
    present: (lastContactAtMs ?? -Infinity) > nowMs - PRESENT_MS,
    lastContactAtMs,
    open: openWork(db, hostId),
    held,
  };
}

/** Every enrolled dispatcher, as it is at this moment. */
export function readFleet(
  db: Queries,
  state: RolloutState,
  transition: Transition | undefined,
  askedAt: (hostId: string) => number | undefined,
  nowMs: number,
): readonly FleetHost[] {
  const revocations = readRevocations(db);
  const held = new Map(
    readSwitches(db, "open")
      .filter((taken) => holdsHost(taken, nowMs))
      .map((taken) => [taken.hostId, taken]),
  );
  return readEnrollments(db)
    .filter(({ role, status }) => role === "dispatcher" && status === "active")
    .map((enrollment) => {
      const { hostId } = enrollment;
      return hostOf(
        db,
        enrollment,
        state,
        transition,
        revocations,
        held.get(hostId),
        askedAt(hostId),
        nowMs,
      );
    });
}

/** Whether a host can take work now and nothing is about to change it. */
export const serves = (
  { present, tested, revoked, held, enrollment }: FleetHost,
  nowMs: number,
): boolean =>
  present && !revoked && !held && tested && enrollment.grantExpiresAtMs > nowMs;
