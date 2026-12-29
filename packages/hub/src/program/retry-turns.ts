// Scope: the turn of a retry that a person asked for. It is offered before
// automatic work, and while no machine can take it, it keeps the next slot that
// it could use. A wait of hours is reported once.
import type { AllowedProviders, TestPostgres } from "@jig/protocol/contract";
import type { HubClock } from "../core/clock.ts";
import {
  type AskedRetry,
  passOfRetry,
  type RetryPass,
  type RetryWait,
} from "../storage/asked-retries.ts";
import type { HostStage } from "../storage/host-stages.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";

/** What an offer asks of the host that gets it. */
export interface HostNeeds {
  readonly repo: string;
  readonly prefer?: string | undefined;
  readonly avoid?: string | undefined;
  readonly workId: string;
  readonly takenOver?: boolean;
  readonly conflictPrecheck?: boolean;
  readonly stage?: HostStage;
  readonly allowedProviders?: AllowedProviders | null | undefined;
  readonly testPostgres?: TestPostgres | undefined;
}

/** The loops that offer work. */
export type OfferPass = RetryPass | "rounds";

/** After this long a retry that still waits for a machine is reported. */
export const LONG_RETRY_WAIT_MS = 4 * 60 * 60_000;
/** A loop looks again within a minute at what it could not offer. A retry that
 * its loop has not looked at for this long keeps no slot from other work. */
const KEPT_MS = 180_000;
/** How long automatic work waits for the first look at a retry. */
const FIRST_LOOK_MS = 60_000;

interface Waiting {
  readonly needs: HostNeeds;
  readonly retry: AskedRetry;
  readonly seenAtMs: number;
}

export interface RetryTurnOptions {
  readonly storage: Pick<
    RecoveredHubStorage,
    "askedRetries" | "keepRetryWaits" | "quarantine" | "retryWaitReported"
  >;
  readonly clock: Pick<HubClock, "wallMs">;
  /** Told of each retry that no machine could take for hours. */
  readonly onLongWait: (retry: RetryWait) => void;
}

const nameOf = ({ workId, attempt }: Pick<AskedRetry, "workId" | "attempt">) =>
  `${workId} ${attempt}`;

const passOfOffer = ({ workId, stage }: HostNeeds): OfferPass =>
  workId.startsWith("pull:") && stage !== "followup"
    ? "rounds"
    : passOfRetry({ workId });

export function createRetryTurns({
  storage,
  clock,
  onLongWait,
}: RetryTurnOptions) {
  /** From when on the loops can look at the retries. */
  let openedAtMs = clock.wallMs();
  const waiting = new Map<string, Waiting>();
  const began = new Map<OfferPass, number>();
  const looked = new Map<RetryPass, number>();
  /** The stored waits of each loop, as its last pass kept them. */
  const stored = new Map<RetryPass, readonly RetryWait[]>();

  /** Whether less than this has passed. A time ahead of the clock, which then
   * stepped back, is not recent, so that nothing waits until it comes. */
  const isWithin = (limitMs: number, atMs: number) =>
    Math.abs(clock.wallMs() - atMs) < limitMs;

  /** The retries that their own loop has not looked at yet, also since this
   * Hub started. Other work lets them go first, for a short time. */
  function unseen(): readonly AskedRetry[] {
    return storage
      .askedRetries()
      .filter(
        (retry) =>
          (looked.get(passOfRetry(retry)) ?? -1) < retry.askedAtMs &&
          isWithin(FIRST_LOOK_MS, Math.max(retry.askedAtMs, openedAtMs)),
      );
  }

  /** Store which retries of the loop wait. A pass without a change writes
   * nothing. */
  async function keepWaits(pass: RetryPass): Promise<readonly RetryWait[]> {
    const now = [...waiting.values()]
      .map(({ retry }) => retry)
      .filter((retry) => passOfRetry(retry) === pass);
    const known = stored.get(pass);
    const names = new Set(known?.map(nameOf));
    if (
      known?.length === now.length &&
      now.every((retry) => names.has(nameOf(retry)))
    )
      return known;
    const kept = await storage.keepRetryWaits(pass, now);
    if (!kept.ok) return [];
    stored.set(pass, kept.value);
    return kept.value;
  }

  async function reportLongWaits(pass: RetryPass): Promise<void> {
    const reported = new Set<string>();
    const waits = await keepWaits(pass);
    for (const wait of waits) {
      if (wait.reported || clock.wallMs() - wait.sinceMs < LONG_RETRY_WAIT_MS)
        continue;
      // Told first: a Hub that stops in between tells it twice, not never.
      onLongWait(wait);
      if ((await storage.retryWaitReported(wait)).ok)
        reported.add(nameOf(wait));
    }
    if (reported.size)
      stored.set(
        pass,
        waits.map((wait) =>
          reported.has(nameOf(wait)) ? { ...wait, reported: true } : wait,
        ),
      );
  }

  return {
    /** Whether this loop lets another one look first: the oldest retry that
     * nobody looked at yet is the other's. */
    letsFirst(pass: OfferPass): boolean {
      const [oldest] = unseen();
      return oldest !== undefined && passOfRetry(oldest) !== pass;
    },

    /** A loop begins to look at all its work. */
    begins(pass: OfferPass): void {
      began.set(pass, clock.wallMs());
    },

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

    /** Whether this automatic work waits for a retry that no loop has looked
     * at, such as one that was asked for since this pass began. */
    defers(needs: HostNeeds): boolean {
      const owed = unseen();
      if (!owed.length) return false;
      if (storage.askedRetries().some(({ workId }) => workId === needs.workId))
        return false;
      const pass = passOfOffer(needs);
      return owed.some(
        (retry) =>
          passOfRetry(retry) !== pass ||
          retry.askedAtMs > (began.get(pass) ?? -1),
      );
    },

    /** What the retries need that go before this work: all that wait for a
     * machine, or for a retry those that were asked for earlier. */
    ahead(workId: string): readonly HostNeeds[] {
      if (!waiting.size) return [];
      const asked = storage.askedRetries();
      const own = asked.findIndex((retry) => retry.workId === workId);
      return asked
        .slice(0, own < 0 ? undefined : own)
        .flatMap((retry) => waiting.get(nameOf(retry)) ?? [])
        .filter(({ seenAtMs }) => isWithin(KEPT_MS, seenAtMs))
        .map(({ needs }) => needs);
    },

    /** An offer of this work was tried. A string says why no host took it. */
    tried(needs: HostNeeds, result: boolean | string): void {
      const { workId } = needs;
      const retry = storage
        .askedRetries()
        .find((asked) => asked.workId === workId);
      if (!retry) return;
      if (typeof result === "string")
        waiting.set(nameOf(retry), {
          needs,
          retry,
          seenAtMs: clock.wallMs(),
        });
      else if (result) waiting.delete(nameOf(retry));
    },

    /** The loop has looked at all its work. A retry that it did not try to
     * offer waits for something else than a machine, or is over. The Hub
     * offers nothing in its quarantine, so that counts as no look. */
    async passed(pass: RetryPass): Promise<void> {
      if (storage.quarantine().active) {
        openedAtMs = clock.wallMs();
        return;
      }
      const sinceMs = began.get(pass) ?? clock.wallMs();
      for (const [name, { retry, seenAtMs }] of waiting)
        if (passOfRetry(retry) === pass && seenAtMs < sinceMs)
          waiting.delete(name);
      looked.set(pass, sinceMs);
      await reportLongWaits(pass);
    },
  };
}

export type RetryTurns = ReturnType<typeof createRetryTurns>;
