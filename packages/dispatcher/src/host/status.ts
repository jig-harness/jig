// Scope: what this host tells the Hub of itself between attempts (OP-HOST-03):
// its slots, and the runners it passes over. The newest sample replaces the
// ones before it, so only that one is sent until it arrives.
import type { HostStatusRequest } from "@jig/protocol/contract";
import type { HostPorts } from "./attempt.ts";
import { mayAnswerLater } from "./hub.ts";
import { pause } from "./lease.ts";
import type { Skip } from "./runners.ts";
import type { Seats } from "./seats.ts";

const RETRY_MS = 5_000;
type Sample = HostStatusRequest["payload"];

export function statusReport(
  { hub, clock, log }: Pick<HostPorts, "hub" | "clock" | "log">,
  counts: Seats["counts"],
  ending: AbortSignal,
) {
  let skipped: readonly Skip[] = [];
  let hasNews = false;
  let seq = 0;
  let sending: Promise<void> | undefined;

  function sample(): Sample {
    seq += 1;
    return {
      hostSampleSeq: seq,
      sampledAtMs: clock.now(),
      ...counts(),
      degraded: skipped.length > 0,
      accountWalls: skipped.map(({ runner, why, untilMs }) => ({
        provider: runner,
        state: "exhausted",
        // No time ends a failed sign-in. Its owner does.
        resetsAtMs: why === "limit" ? untilMs : null,
      })),
    };
  }

  async function send() {
    while (hasNews && !ending.aborted) {
      hasNews = false;
      try {
        await hub.status(sample());
      } catch (error) {
        if (!mayAnswerLater(error)) {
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
    /** An attempt let go of its place. Only beside a runner that is passed
     * over does the Hub go by the attempts that are left. */
    freed() {
      if (skipped.length > 0) say(skipped);
    },
    ended: () => sending,
  };
}
