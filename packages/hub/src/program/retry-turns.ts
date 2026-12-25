// Scope: the turn of a retry that a person asked for. It is offered before
// automatic work, and while no machine has room for it, it keeps the next slot
// that it could use. A wait of hours is reported once.
import type { AllowedProviders, TestPostgres } from "@jig/protocol/contract";
import type { HubClock } from "../core/clock.ts";
import type { AskedRetry } from "../storage/asked-retries.ts";
import type { HostStage } from "../storage/host-stages.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";

/** What an offer asks of the host that gets it. */
export interface HostNeeds {
  readonly repo: string;
  readonly prefer?: string | undefined;
  readonly avoid?: string | undefined;
  readonly workId: string;
  readonly takenOver?: boolean;
  readonly stage?: HostStage;
  readonly allowedProviders?: AllowedProviders | null | undefined;
  readonly testPostgres?: TestPostgres | undefined;
}

/** The loops that offer what a person can ask to retry. */
type RetryPass = "pickups" | "followups";

/** After this long a retry that still waits for a machine is reported. */
export const LONG_RETRY_WAIT_MS = 4 * 60 * 60_000;
/** A loop looks again within a minute at what it could not offer. A retry that
 * its loop has not looked at for this long keeps no slot from other work. */
const KEPT_MS = 180_000;
/** How long the repair rounds wait for the first look at a retry. */
const FIRST_LOOK_MS = 60_000;

interface Waiting {
  readonly needs: HostNeeds;
  readonly retry: AskedRetry;
  readonly seenAtMs: number;
}

export interface RetryTurnOptions {
  readonly storage: Pick<
    RecoveredHubStorage,
    "askedRetries" | "reportRetryWaits"
  >;
  readonly clock: Pick<HubClock, "wallMs">;
  /** Told once of each retry that has waited for hours. */
  readonly onLongWait: (retry: AskedRetry) => void;
}

const passOf = ({ workId }: AskedRetry): RetryPass =>
  workId.startsWith("pull:") ? "followups" : "pickups";
const nameOf = ({ workId, attempt }: AskedRetry) => `${workId} ${attempt}`;

export function createRetryTurns({
  storage,
  clock,
  onLongWait,
}: RetryTurnOptions) {
  const startedAtMs = clock.wallMs();
  const waiting = new Map<string, Waiting>();
  const looked = new Map<RetryPass, number>();
  const reported = new Set<string>();

  async function reportLongWaits(pass: RetryPass) {
    const long = [...waiting.values()]
      .map(({ retry }) => retry)
      .filter(
        (retry) =>
          passOf(retry) === pass &&
          clock.wallMs() - retry.askedAtMs >= LONG_RETRY_WAIT_MS &&
          !reported.has(nameOf(retry)),
      );
    if (!long.length) return;
    const answer = await storage.reportRetryWaits(long);
    if (!answer.ok) return;
    for (const retry of long) reported.add(nameOf(retry));
    answer.value.forEach(onLongWait);
  }

  return {
    /** These items with the asked retries first, the oldest ahead. */
    askedFirst<Item>(
      items: readonly Item[],
      workIdOf: (item: Item) => string,
    ): readonly Item[] {
      const asked = storage.askedRetries().map(({ workId }) => workId);
      if (!asked.length) return items;
      const placeOf = (item: Item) => {
        const place = asked.indexOf(workIdOf(item));
        return place < 0 ? asked.length : place;
      };
      return items.toSorted((a, b) => placeOf(a) - placeOf(b));
    },

    /** What the retries need that go before this work: all that wait for a
     * machine, or for a retry those that were asked for earlier. */
    ahead(workId: string): readonly HostNeeds[] {
      if (!waiting.size) return [];
      const unused = storage.askedRetries();
      const own = unused.findIndex((retry) => retry.workId === workId);
      const seenSinceMs = clock.wallMs() - KEPT_MS;
      return unused
        .slice(0, own < 0 ? undefined : own)
        .flatMap((retry) => waiting.get(nameOf(retry)) ?? [])
        .filter(({ seenAtMs }) => seenAtMs > seenSinceMs)
        .map(({ needs }) => needs);
    },

    /** An offer of this work was tried. `waits` says that no host took it. */
    tried(needs: HostNeeds, waits: boolean): void {
      const { workId } = needs;
      const retry = storage
        .askedRetries()
        .find((asked) => asked.workId === workId);
      if (!retry) return;
      if (waits)
        waiting.set(nameOf(retry), {
          needs,
          retry,
          seenAtMs: clock.wallMs(),
        });
      else waiting.delete(nameOf(retry));
    },

    /** A loop has looked at all its work. What it did not try to offer waits
     * for something else than a machine, or is over. */
    async passed(pass: RetryPass, sinceMs: number): Promise<void> {
      for (const [name, { retry, seenAtMs }] of waiting)
        if (passOf(retry) === pass && seenAtMs < sinceMs) waiting.delete(name);
      looked.set(pass, sinceMs);
      await reportLongWaits(pass);
    },

    /** Whether a retry was asked for that its loop has not looked at yet, also
     * since this Hub started. The rounds let it go first, for a short time. */
    unseen(): boolean {
      const nowMs = clock.wallMs();
      return storage
        .askedRetries()
        .some(
          (retry) =>
            (looked.get(passOf(retry)) ?? -1) < retry.askedAtMs &&
            nowMs - Math.max(retry.askedAtMs, startedAtMs) < FIRST_LOOK_MS,
        );
    },
  };
}

export type RetryTurns = ReturnType<typeof createRetryTurns>;
