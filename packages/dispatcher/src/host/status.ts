// Scope: what this host tells the Hub of itself between attempts (OP-HOST-03):
// its slots, and the runners it passes over. The newest sample replaces the
// ones before it, so only that one is sent until it arrives.
import type { HostStatusRequest } from "@jig/protocol/contract";
import { HubRefusal } from "@jig/protocol/enrollment-failure";
import type { HostPorts } from "./attempt.ts";
import { mayAnswerLater } from "./hub.ts";
import { pause } from "./lease.ts";
import type { Skip } from "./runners.ts";
import type { Seats } from "./seats.ts";

const RETRY_MS = 5_000;
const REPORT_MS = 30_000;
/** As many as one sample may name. */
const MOST_UNPLACED = 32;
type Sample = HostStatusRequest["payload"];

/** A grant that is just changing passes. Without another try the Hub would go
 * on with the last sample, maybe that of a pause that is over. */
const mayPass = (error: unknown) =>
  mayAnswerLater(error) ||
  (error instanceof HubRefusal && error.code === "grant-stale");

export function statusReport(
  {
    hub,
    clock,
    log,
    config,
  }: Pick<HostPorts, "hub" | "clock" | "log" | "config">,
  counts: Seats["counts"],
  ending: AbortSignal,
) {
  let paused = config.isPaused();
  let skipped: readonly Skip[] = [];
  /** Why no runner takes an offer, by its work, the newest last. */
  const unplaced = new Map<string, string>();
  let hasNews = false;
  let seq = 0;
  let sampledAtMs = 0;
  let sending: Promise<void> | undefined;

  function sample(): Sample {
    seq += 1;
    sampledAtMs = clock.now();
    return {
      hostSampleSeq: seq,
      sampledAtMs,
      ...counts(),
      ...(paused ? { availableSlots: 0 } : {}),
      degraded: paused || skipped.length > 0,
      accountWalls: skipped.map(({ runner, why, untilMs }) => ({
        provider: runner,
        state: "exhausted",
        // No time ends a failed sign-in. Its owner does.
        resetsAtMs: why === "limit" ? untilMs : null,
      })),
      ...(unplaced.size
        ? {
            unplacedWork: [...unplaced].map(([workId, reason]) => ({
              workId,
              reason,
            })),
          }
        : {}),
    };
  }

  async function send() {
    while (hasNews && !ending.aborted) {
      hasNews = false;
      try {
        await hub.status(sample());
      } catch (error) {
        if (!mayPass(error)) {
          // The work goes on without it. The feed says if this host may not.
          log("status-refused", { reason: String(error) });
          return;
        }
        hasNews = true;
        await pause(RETRY_MS, ending);
      }
    }
  }

  function say(latest: readonly Skip[]) {
    skipped = latest;
    hasNews = true;
    sending ??= Promise.resolve()
      .then(send)
      .finally(() => {
        sending = undefined;
      });
  }

  return {
    say,
    refresh() {
      if (clock.now() - sampledAtMs >= REPORT_MS) say(skipped);
    },
    checkPause() {
      const current = config.isPaused();
      if (current === paused) return;
      paused = current;
      say(skipped);
    },
    /** Tell the Hub why no runner takes the work, or that one does now. False
     * when it heard the same before. */
    place(workId: string, reason?: string): boolean {
      if (unplaced.get(workId) === reason) return false;
      unplaced.delete(workId);
      if (reason) unplaced.set(workId, reason);
      const [oldest] = unplaced.keys();
      if (oldest !== undefined && unplaced.size > MOST_UNPLACED)
        unplaced.delete(oldest);
      say(skipped);
      return true;
    },
    /** An attempt let go of its place. Only beside a runner that is passed
     * over does the Hub go by the attempts that are left. */
    freed() {
      if (skipped.length > 0) say(skipped);
    },
    ended: () => sending,
  };
}
