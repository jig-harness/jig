// Scope: pure SQLite clock helpers for two-hosts walkthroughs, kept separate
// from `two-hosts-fixture.ts` so their unit tests need no PostgreSQL server.
import { existsSync, readdirSync } from "node:fs";
import { readHub } from "./hub-sources-fixture.ts";

/** One step of `inMinutes`: shorter than the 10 s harness handshake and the
 * Hub's 5 s / 10 s read deadlines, at ~60 s per 8.5 s overall. */
const STEP_MS = 3_500;
const STEP_WAIT_MS = 500;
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

/** A dispatcher probes its harness inside a `jig-probe-*` temp directory
 * before claiming an offer. */
export const hasHarnessProbe = (directory: string): boolean => {
  try {
    return readdirSync(directory).some((name) => name.startsWith("jig-probe-"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
};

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
    // Step below the 10 s harness handshake and Hub 5 s / 10 s read deadlines,
    // and wait for live work to finish.
    await Promise.race([over, Bun.sleep(waitMs)]);
    if (isOver) break;
    if (isBusy()) continue;
    const step = Math.min(stepMs, maxWaitMs - advanced);
    advance(step);
    advanced += step;
  }
  return await over;
}
