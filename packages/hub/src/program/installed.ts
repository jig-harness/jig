// Scope: what a start checks before its recovery, and the proof that the next
// start of a paused Hub would pass these checks and its recovery.
import type { HubClock } from "../core/clock.ts";
import type { RecoveryFence } from "../recovery-log/port.ts";
import { databaseOf } from "../storage/database.ts";
import { readRun } from "../storage/origin.ts";
import { requireRoomFor } from "../storage/room.ts";
import { loadRelay, measurePackage } from "./artifacts.ts";
import type { Config } from "./config.ts";
import { checked, checkedAsync, diagnostic, Refusal } from "./failure.ts";
import { holdFullStart, reportPause } from "./pause-watch.ts";
import {
  logFiles,
  proveRecovery,
  type RecoveryChecks,
  requireWholeLog,
} from "./recovery.ts";
import type { Logger } from "./recovery-connection.ts";
import { type ServerWait, serverWait } from "./server-wait.ts";

// Starting never creates a database, and it never adopts one that provisioning
// did not finish: the operator provisions again, which completes it.
export async function requireProvisioned(storage: Config["storage"]) {
  const database = checked("storage-unavailable", () => databaseOf(storage));
  if (await checkedAsync("storage-unavailable", database.isCopy))
    throw Refusal.restore();
  if (!(await checkedAsync("storage-unavailable", database.isProvisioned)))
    throw new Refusal("unprovisioned-database");
  // Refuse a foreign or damaged database before the anchor's fence moves.
  await checkedAsync("storage-unavailable", database.verify);
}

/** The digest of the installed package, which must be the configured one. */
export function requirePackage(expected: string): string {
  const digest = checked("package-incompatible", measurePackage);
  if (digest !== expected) throw new Refusal("package-incompatible");
  return digest;
}

export const requireRelay = (config: Config) =>
  checked("relay-incompatible", () =>
    loadRelay(config.relayPath, config.expectedRelayDigest),
  );

/** Wait before a start that failed with `error` ends, when a disk is full. */
const holdStart = (
  error: unknown,
  { storage, recovery }: Config,
  clock: HubClock,
  startedAtMs: number,
  logger: Logger,
): Promise<void> =>
  holdFullStart(error, {
    clock,
    startedAtMs,
    requireRoom: () =>
      requireRoomFor([storage.databasePath, ...logFiles(recovery)]),
    onReport(report, problem) {
      reportPause(logger)(report, problem);
      console.error(
        `${diagnostic(error)}\nThe disk is full. This start waits until it has run for 20 minutes, so that its service manager does not give up on it, and then ends. Free space and restart it to go on earlier.`,
      );
    },
  });

const WAITING = {
  away: "PostgreSQL is away. This start tries again until its server answers",
  held: "A session of an earlier Hub still holds the lock on the decisions. This start waits until PostgreSQL has ended that session",
} as const;

/** The wait of a start whose PostgreSQL server is away. */
const waitForServer = (
  { storage }: Config,
  clock: HubClock,
  startedAtMs: number,
  logger: Logger,
) =>
  serverWait({
    clock,
    startedAtMs,
    lastRun: () => {
      const run = readRun(storage.databasePath);
      return run && `${run.fence} ${run.commits}`;
    },
    decider: (known) => databaseOf(storage).decider(known),
    onWait(why, code, problem) {
      const cause = code ?? "storage-error";
      reportPause(logger)(
        { sinceMs: clock.wallMs(), cause, needs: "nothing" },
        problem,
      );
      console.error(
        `${cause}: ${problem}\n${WAITING[why]}, and ends once it has run for 20 minutes, so that its service manager does not give up on it.`,
      );
    },
  });

/** What a start asks last before it moves the fence, which stops a Hub that
 * serves. One whose session was cut off may still have a decision open. */
export const fenceChecks = (storage: Config["storage"], wait: ServerWait) => ({
  async beforeFence() {
    await databaseOf(storage).requireUndecided();
    wait.requireNoOther();
  },
  onFenced: wait.fenced,
});

/** Run `serve`, and again after each wait for PostgreSQL. It has closed
 * everything when it fails, so a stop ends a wait at once. */
export async function serveOnceAnswered(
  {
    config,
    clock,
    startedAtMs,
    logger,
    isOver,
  }: {
    readonly config: Config;
    readonly clock: HubClock;
    readonly startedAtMs: number;
    readonly logger: Logger;
    /** Whether the start came through, or somebody asked it to stop. */
    readonly isOver: () => boolean;
  },
  serve: (wait: ServerWait) => Promise<void>,
): Promise<void> {
  const wait = waitForServer(config, clock, startedAtMs, logger);
  for (;;)
    try {
      wait.begin();
      return await serve(wait);
    } catch (error) {
      if (isOver()) throw error;
      if (await wait.again(error)) continue;
      await holdStart(error, config, clock, startedAtMs, logger);
      throw error;
    }
}

/** Prove that a start with this configuration would come through everything it
 * checks before it first changes something. The addresses are still ours. While
 * the log is in doubt, only look at it until it is whole again. */
export async function proveStart(
  config: Config,
  storage: Config["storage"],
  clock: HubClock,
  logger: Logger,
  { fence }: { readonly fence: RecoveryFence },
  checks: RecoveryChecks,
  isLogInDoubt: boolean,
): Promise<void> {
  if (isLogInDoubt) requireWholeLog(config.recovery);
  await requireProvisioned(storage);
  requirePackage(config.expectedPackageDigest);
  requireRelay(config);
  await proveRecovery(config.recovery, storage, clock, logger, fence, checks);
}
