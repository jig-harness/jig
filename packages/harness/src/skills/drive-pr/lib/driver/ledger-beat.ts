/**
 * The ledger's beat: while this driver owns the drive, its running ledger's
 * heartbeat is renewed every `LEDGER_BEAT_SECONDS`, from a timer of its own.
 * The round loop awaits its passes, gate polls, CI polls, quota sleeps and
 * mailbox pauses, so the timer runs through each of them, and a wait added
 * later beats without asking for it. That is what lets another clone read a
 * few missed beats as a dead driver (`../ledger-window.ts`).
 *
 * A beat renews the heartbeat and nothing else (`refreshHeartbeat`): two
 * billed requests, the update and its read-back, since a listing nobody
 * changed is answered `304`. One that does not land is tried again after
 * `RETRY_MS`, and one the forge's rate limit refused as soon as that limit
 * has reset. A beat that finds another clone's newer claim ends this driver:
 * the pass is stopped and every wait cut short, as for a lock another driver
 * recovered.
 */
import {
  duringShutdown,
  shutdownRequested,
} from "../../../../../../../plugin/shared/cleanup.ts";
import { LEDGER_BEAT_SECONDS } from "../../../../../../../plugin/shared/liveness.ts";
import {
  forgeLimitHeld,
  withIsolatedForgeLimit,
} from "../../../../../../../plugin/shared/outbound/forge-limit-seen.ts";
import { failureText } from "../../../../../../../plugin/shared/failure-text.ts";
import { currentMs } from "../../../../../../../plugin/shared/time.ts";
import {
  type HeartbeatRefresh,
  ledgerDriverFromEnv,
  refreshHeartbeat,
} from "../state/ledger-mirror.ts";
import { resolveStateDir } from "../state/store.ts";
import { afterHandoff } from "./ledger-handoff.ts";
import { noteTakeover } from "./lifecycle.ts";
import { driverRuntime } from "./runtime.ts";

/** How often the timer looks whether a beat is due: a fraction of the beat, so a retry or a host that slept is not a whole beat late. */
const TICK_MS = 15_000;
/** How soon a beat that did not land is tried again. */
const RETRY_MS = 30_000;

export interface LedgerBeat {
  /** Stop beating and wait for a beat in flight, so nothing of it follows the next ledger write. */
  stop(): Promise<void>;
}

interface BeatPacing {
  beatMs?: number;
  tickMs?: number;
  retryMs?: number;
}

/**
 * Beat for PR `pr` until stopped. `publish` writes the whole ledger and
 * answers with `handoff`'s exit, for a driver whose first write did not land:
 * until then its claim, not its ledger, holds the drive.
 */
export function startLedgerBeat(
  pr: string,
  publish: () => Promise<number>,
  pacing: BeatPacing = {},
): LedgerBeat {
  const beatMs = pacing.beatMs ?? LEDGER_BEAT_SECONDS * 1000;
  const retryMs = pacing.retryMs ?? RETRY_MS;
  let beatAt = currentMs();
  let wait = beatMs;
  let failing = false;
  let inFlight: Promise<void> | null = null;

  const missed = (why: string): void => {
    if (!failing)
      console.error(
        `ledger: PR #${pr}'s heartbeat was not renewed (${why}); trying again until it is.`,
      );
    failing = true;
    wait = retryMs;
  };

  const beat = async (): Promise<void> => {
    const driver = ledgerDriverFromEnv();
    if (driver === null) return;
    const stateDir = await resolveStateDir();
    let until = 0;
    const result = await withIsolatedForgeLimit(
      async (): Promise<HeartbeatRefresh> => {
        const refreshed = await refreshHeartbeat(pr, stateDir, driver);
        until = forgeLimitHeld()?.until ?? 0;
        return refreshed;
      },
    );
    beatAt = currentMs();
    if (result.kind === "displaced") return displace(pr, result.why);
    if (result.kind === "unpublished") {
      const code = await publish();
      if (afterHandoff(code) === "unwritten")
        return missed(
          `${result.why}, and publishing it did not land (drive-state.ts handoff exited ${code})`,
        );
      wait = retryMs;
      return;
    }
    if (result.kind === "lost") return missed(result.why);
    if (result.kind === "failed") {
      missed(result.why);
      wait = Math.max(wait, until - beatAt);
      return;
    }
    if (failing)
      console.error(`ledger: PR #${pr}'s heartbeat is renewed again.`);
    failing = false;
    wait = beatMs;
  };

  const timer = setInterval(() => {
    if (shutdownRequested()) return;
    // The wall clock, not a monotonic one: a host that slept is late.
    const elapsed = currentMs() - beatAt;
    if (inFlight !== null || (elapsed >= 0 && elapsed < wait)) return;
    // A beat that shutdown overtakes runs to its end, so it lets go of the
    // ledger's write lock before the driver's last write asks for it.
    inFlight = duringShutdown(beat)
      .catch((error: unknown) => {
        beatAt = currentMs();
        missed(failureText(error));
      })
      .finally(() => {
        inFlight = null;
      });
  }, pacing.tickMs ?? TICK_MS);
  timer.unref?.();
  return {
    async stop(): Promise<void> {
      clearInterval(timer);
      await inFlight;
    },
  };
}

/** Another clone's newer claim took the drive: stop the pass and every wait, and let the settlement end the drive `TAKEN_OVER`. */
function displace(pr: string, why: string): void {
  console.error(
    `drive.ts: taken over: ${why}, so that clone drives PR #${pr} now; stopping this driver's pass.`,
  );
  driverRuntime.displaced = true;
  noteTakeover({ what: `PR #${pr} drive` });
}
