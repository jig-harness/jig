// Scope: the upkeep of the Inbox's messages in a running Hub. Every ten minutes
// it removes the messages that have had their time, and purges their text from
// every recoverable copy, whether or not anybody posts or reads. A purge that
// fails leaves its message, and the next pass tries again. A stop ends the loop
// between two batches.
import { INBOX_MESSAGE_LIFETIME_MS } from "@jig/protocol/inbox-post";
import { observeLoopPass } from "../adapters/loop-stalls.ts";
import { createTimeTrust, type HubClock } from "../core/clock.ts";
import { faultKind } from "../intake/defect.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";

export interface InboxUpkeepOptions {
  readonly clock: HubClock;
  readonly storage: Pick<RecoveredHubStorage, "expireInboxMessages">;
  readonly onDefect: (defect: { readonly cause: string }) => void;
}

const PASS_MS = 600_000;
/** A Hub that was away for long catches up over several passes. */
const PASS_BATCHES = 100;
/** A clock that jumps forward would end messages early, so a pass waits until
 * it has moved evenly for a while, as the first one does. */
const TIME_TRUST = { acceptedSkewMs: 5_000, settleMs: 60_000 };

export function startInboxUpkeep({
  clock,
  storage,
  onDefect,
}: InboxUpkeepOptions): AsyncDisposable {
  const stopping = new AbortController();
  const { signal } = stopping;
  const trust = createTimeTrust(clock, TIME_TRUST);

  async function pass(): Promise<void> {
    if (!trust.check().ok) return;
    const throughMs = clock.wallMs() - INBOX_MESSAGE_LIFETIME_MS;
    for (let batch = 0; batch < PASS_BATCHES && !signal.aborted; batch += 1) {
      try {
        if ((await storage.expireInboxMessages(throughMs)) === 0) return;
      } catch (error) {
        onDefect({ cause: faultKind(error) });
        return;
      }
    }
  }

  async function run(): Promise<void> {
    await clock.sleep(TIME_TRUST.settleMs, signal);
    while (!signal.aborted) {
      await observeLoopPass("inbox-upkeep", pass);
      await clock.sleep(PASS_MS, signal);
    }
  }

  const running = run();
  return {
    async [Symbol.asyncDispose]() {
      stopping.abort();
      await running;
    },
  };
}
