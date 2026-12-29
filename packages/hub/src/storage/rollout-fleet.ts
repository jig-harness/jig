// Scope: what the Hub knows of each host during a rollout: what its process
// runs, whether it is there, the work it holds and the switch that holds it.
// The status and every decision read the fleet here, so both see the same.
import {
  type RunningSet,
  type Revocation,
  standsAt,
  testedAt,
  type Transition,
  type TransitionStep,
} from "@jig/protocol/rolling-upgrade";
import type { InstalledPackages } from "@jig/protocol/rolling-upgrade-host";
import { sql } from "drizzle-orm/sql";
import type { Queries } from "./connection.ts";
import {
  readEnrollments,
  type StoredEnrollment,
} from "./enrollment-records.ts";
import { outstandingEffect } from "./records.ts";
import { isWithdrawn } from "./rollout-gate.ts";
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
  /** The work of everything that a switch would interrupt. Work with two such
   * things is here twice. */
  readonly openWork: readonly string[];
  readonly held: Switch | undefined;
}

/** What a host still has under way: attempts that have not ended, a proposal
 * that waits for its owner too, effects whose outcome is open, and a merge that
 * it sends or that GitHub has not confirmed. */
export const openWork = (
  db: Queries,
  hostId: string,
  nowMs: number,
): readonly string[] =>
  db
    .all<{ work_id: string }>(
      sql`SELECT work_id FROM attempt WHERE p='work' AND host_id=${hostId} AND terminal IS NULL
      UNION ALL SELECT a.work_id FROM (SELECT * FROM effect WHERE ${outstandingEffect}) AS e JOIN attempt AS a
          ON a.p=e.p AND a.work_id=e.work_id AND a.attempt_no=e.attempt_no
          WHERE a.host_id=${hostId} AND a.terminal IS NOT NULL
      UNION ALL SELECT pull_id AS work_id FROM merge_wish WHERE p='work' AND json_extract(body,'$.send.hostId')=${hostId}
          AND (json_extract(body,'$.wish.stage')='verifying' OR (json_extract(body,'$.wish.stage')='sending'
            AND CAST(json_extract(body,'$.send.until') AS INTEGER)>${nowMs}))`,
    )
    .map(({ work_id }) => work_id);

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
    revoked: Boolean(set && isWithdrawn(db, revocations, transition, set)),
    present: (lastContactAtMs ?? -Infinity) > nowMs - PRESENT_MS,
    lastContactAtMs,
    openWork: openWork(db, hostId, nowMs),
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
