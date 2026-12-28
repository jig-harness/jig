// Scope: pure SQLite clock helpers for two-hosts walkthroughs, kept separate
// from `two-hosts-fixture.ts` so their unit tests need no PostgreSQL server.
import { existsSync } from "node:fs";
import { readHub } from "./hub-sources-fixture.ts";

/** One step of `inMinutes`: shorter than a 60 s reservation and offer TTL,
 * at the same overall pace as 60 s per 8 s. */
const STEP_MS = 15_000;
const STEP_WAIT_MS = 2_000;
/** Total time `inMinutes` may pass (fewer than a 5-minute lease). */
const MAX_WAIT_MS = 4 * 60_000;

interface ClockEffect {
  readonly reservation: string;
  readonly workId: string;
  readonly status: "reserved" | "possibly-sent";
}

export const clockEffects = (
  databasePath: string,
  nowMs: number,
): ClockEffect[] =>
  existsSync(databasePath)
    ? readHub(databasePath, (db) =>
        db
          .query<ClockEffect, [number]>(
            `SELECT reservation, work_id AS workId, status
               FROM effect WHERE p='work'
                 AND (status='possibly-sent' OR (status='reserved' AND expires_ms > ?))`,
          )
          .all(nowMs),
      )
    : [];

/** A consumed admission can still expire before the dispatcher sends its write. */
export const hasEffectInFlight = (
  databasePath: string,
  nowMs: number,
  reconciling?: ReadonlySet<string>,
): boolean =>
  clockEffects(databasePath, nowMs).some(
    ({ reservation, status }) =>
      status === "reserved" || !reconciling?.has(reservation),
  );

interface StepWhileIdleOptions {
  readonly isBusy: () => boolean;
  readonly advance: (ms: number) => void;
  readonly stepMs?: number;
  readonly waitMs?: number;
  readonly maxWaitMs?: number;
}

/** Advance a test clock in bounded steps while `awaited` is pending and no
 * work is under way. */
export async function stepWhileIdle<T>(
  awaited: Promise<T>,
  {
    isBusy,
    advance,
    stepMs = STEP_MS,
    waitMs = STEP_WAIT_MS,
    maxWaitMs = MAX_WAIT_MS,
  }: StepWhileIdleOptions,
): Promise<T> {
  let isOver = false;
  const over = awaited.finally(() => {
    isOver = true;
  });
  for (let advanced = 0; advanced < maxWaitMs; ) {
    // Step in 15 s increments (shorter than a 60 s reservation or offer TTL),
    // and wait for live work to finish.
    await Promise.race([over, Bun.sleep(waitMs)]);
    if (isOver) break;
    if (isBusy()) continue;
    advance(stepMs);
    advanced += stepMs;
  }
  return await over;
}
