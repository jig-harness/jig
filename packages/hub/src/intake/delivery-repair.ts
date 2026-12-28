import { measureLoopWork, observeLoopPass } from "../adapters/loop-stalls.ts";
// Scope: recover missed GitHub webhooks while their App log can account for
// them. The log holds the outcomes of asynchronous requests across Hub starts.
import type {
  DeliveryEntry,
  DeliveryLog,
} from "../adapters/sources/delivery-log.ts";
import {
  DELIVERY_ATTEMPT_LIMIT,
  type DeliveryAttempt,
} from "../storage/delivery-repair.ts";
import type { HubClock } from "../core/clock.ts";
import type { OnDefect } from "./defect.ts";
import { faultKind } from "./defect.ts";

const INITIAL_LOOKBACK_MS = 3_600_000;
const RETENTION_MS = 3 * 24 * INITIAL_LOOKBACK_MS;
const INTERVAL_MS = 30_000;
const LOG_SETTLE_MS = 30_000;
const CHECKPOINT_MS = 300_000;
/** How far GitHub's entries may be out of order. It promises none. */
const ORDER_SLACK_MS = 60_000;
/** A full read asks about every open item, so deliveries that keep failing
 * lead to one in this time. */
const SCAN_SPACING_MS = 3_600_000;
const MAX_PAGES = 10;
const MAX_REDELIVERIES = 50;
const SEND_SPACING_MS = 250;
const OUTCOME_WAIT_MS = 60_000;

interface RepairOptions {
  readonly clock: HubClock;
  readonly log: Pick<DeliveryLog, "list" | "redeliver">;
  readonly repositoryId: string;
  readonly ready: () => Promise<boolean>;
  readonly serving: () => boolean;
  readonly through: () => number | undefined;
  readonly advance: (through: number) => Promise<{ readonly ok: boolean }>;
  readonly lastAttempt: (guid: string) => DeliveryAttempt;
  readonly reserveAttempt: (guid: string) => Promise<boolean>;
  readonly scanRepository: (signal: AbortSignal) => Promise<boolean>;
  readonly onDefect: OnDefect;
}

const retryable = (status: number) =>
  status === 0 ||
  status === 401 ||
  status === 408 ||
  status === 429 ||
  status >= 500;

type Failure = { newest: DeliveryEntry; attempts: number; oldEnough: boolean };

function collect(
  entries: readonly DeliveryEntry[],
  repositoryId: string,
  cutoff: number,
) {
  const successful = new Set<string>();
  const failed = new Map<string, Failure>();
  for (const entry of entries) {
    if (entry.repositoryId !== undefined && entry.repositoryId !== repositoryId)
      continue;
    if (entry.status >= 200 && entry.status < 300) successful.add(entry.guid);
    const previous = failed.get(entry.guid);
    if (previous) {
      previous.attempts += Number(entry.redelivery);
      previous.oldEnough ||= entry.at <= cutoff;
    } else {
      failed.set(entry.guid, {
        newest: entry,
        attempts: Number(entry.redelivery),
        oldEnough: entry.at <= cutoff,
      });
    }
  }
  return [...failed.values()]
    .filter(
      ({ newest, oldEnough }) => oldEnough && !successful.has(newest.guid),
    )
    .reverse();
}

function toRetry(
  failures: readonly Failure[],
  now: number,
  lastAttempt: RepairOptions["lastAttempt"],
) {
  const pending: Failure[] = [];
  let waiting = false;
  for (const failure of failures) {
    const { newest, attempts } = failure;
    if (newest.repositoryId === undefined || !retryable(newest.status))
      continue;
    const { count, sentAt } = lastAttempt(newest.guid);
    if (now - Math.max(sentAt, newest.at) < OUTCOME_WAIT_MS) waiting = true;
    else if (Math.max(count, attempts) < DELIVERY_ATTEMPT_LIMIT)
      pending.push(failure);
  }
  return { pending, waiting };
}

/** Add a page without counting an overlapping delivery twice. Answers whether
 * it reached back past `since`. */
function appendPage(
  entries: DeliveryEntry[],
  seen: Set<string>,
  page: readonly DeliveryEntry[],
  since: number,
): boolean {
  for (const entry of page) {
    if (entry.at < since || seen.has(entry.id)) continue;
    seen.add(entry.id);
    entries.push(entry);
  }
  // One old entry among newer ones says nothing about the next page.
  return (page.at(-1)?.at ?? Infinity) < since - ORDER_SLACK_MS;
}

type LogScan =
  | {
      readonly kind: "read";
      readonly entries: readonly DeliveryEntry[];
      /** Why the entries do not account for the whole time. */
      readonly gap?: string;
    }
  | { readonly kind: "held"; readonly waitMs: number | null };

export function startDeliveryRepair(options: RepairOptions): AsyncDisposable {
  const { clock, log, serving, repositoryId, onDefect } = options;
  const stopping = new AbortController();
  const { signal } = stopping;
  const report = (cause: string) =>
    onDefect({ stage: "repair", partition: "work", cause });

  /** Read the log in delivery order, including newer outcomes that may settle
   * an older original. A page limit or an unreadable entry is an explicit
   * coverage gap. */
  async function readLog(since: number): Promise<LogScan> {
    const entries: DeliveryEntry[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    let gap: { gap?: string } = {};
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const result = await log.list(cursor, signal);
      if (!result.ok) {
        report(result.failure.code);
        return { kind: "held", waitMs: result.failure.waitMs };
      }
      const { value } = result;
      const reached = measureLoopWork(() => {
        if (value.unreadable.some((at) => at >= since))
          gap = { gap: "delivery-log-entry" };
        return appendPage(entries, seen, value.entries, since);
      });
      cursor = value.next;
      if (reached || cursor === null) return { kind: "read", entries, ...gap };
    }
    return { kind: "read", entries, gap: "delivery-log-page-limit" };
  }

  async function redeliver(
    pending: readonly Failure[],
  ): Promise<{ readonly waitMs: number | null } | undefined> {
    for (const { newest } of pending.slice(0, MAX_REDELIVERIES)) {
      if (signal.aborted || !serving()) break;
      const answer = await log.redeliver(newest.id, signal, () =>
        options.reserveAttempt(newest.guid),
      );
      if (!answer.ok) {
        report(answer.failure.code);
        return answer.failure;
      }
      await clock.sleep(SEND_SPACING_MS, signal);
    }
    return undefined;
  }

  async function checkpoint(now: number): Promise<number | undefined> {
    const saved = options.through();
    if (saved !== undefined) return saved;
    const initial = now - INITIAL_LOOKBACK_MS;
    if ((await options.advance(initial)).ok) return initial;
    report("repair-checkpoint-refused");
    return undefined;
  }

  // Freeze the cutoff at the beginning of a full read. New failures keep
  // coming in while a scan runs or retries settle.
  let gapScan: { through: number; complete: boolean } | undefined;
  let nextScanAtMs = 0;

  async function scanGap(cutoff: number, reason: string | undefined) {
    if (signal.aborted || !serving()) return;
    if (!gapScan && reason !== undefined) {
      report(reason);
      gapScan = { through: cutoff, complete: false };
    }
    if (!gapScan || gapScan.complete) return;
    if (clock.monotonicMs() < nextScanAtMs) {
      gapScan.through = cutoff;
      return;
    }
    gapScan.complete = await options.scanRepository(signal);
    if (gapScan.complete) nextScanAtMs = clock.monotonicMs() + SCAN_SPACING_MS;
  }

  async function recoverPending(pending: readonly Failure[], through: number) {
    const held = await redeliver(pending);
    if (held && !gapScan) await scanGap(through, "redelivery-unavailable");
    return held?.waitMs ?? null;
  }

  async function inspectLog(since: number, floor: number, cutoff: number) {
    await scanGap(cutoff, since < floor ? "delivery-log-expired" : undefined);
    const page = await readLog(Math.max(since, floor));
    if (!gapScan) {
      if (page.kind === "held")
        await scanGap(cutoff, "delivery-log-unavailable");
      else await scanGap(cutoff, page.gap);
    }
    return page;
  }

  async function advance(since: number, cutoff: number) {
    if (gapScan && !gapScan.complete) return;
    if (!gapScan && cutoff - since < CHECKPOINT_MS) return;
    if (signal.aborted || !serving()) return;
    if ((await options.advance(cutoff)).ok) gapScan = undefined;
    else report("repair-checkpoint-refused");
  }

  async function pass(): Promise<number | null> {
    if (!serving() || !(await options.ready())) return null;
    const now = clock.wallMs();
    const since = await checkpoint(now);
    if (since === undefined || !serving()) return null;
    const cutoff = now - LOG_SETTLE_MS;
    const floor = now - RETENTION_MS;
    const page = await inspectLog(since, floor, cutoff);
    if (page.kind === "held") return page.waitMs;
    const through = gapScan?.through ?? cutoff;
    const { failures, pending, waiting } = measureLoopWork(() => {
      const failures = collect(page.entries, repositoryId, through);
      return { failures, ...toRetry(failures, now, options.lastAttempt) };
    });
    if (pending.length > 0) return await recoverPending(pending, through);
    if (waiting) return null;
    if (!gapScan && failures.length > 0)
      await scanGap(through, "redelivery-failed");
    await advance(since, through);
    return null;
  }

  async function loop() {
    while (!signal.aborted) {
      let wait: number | null = null;
      try {
        wait = await observeLoopPass("source-delivery-repair", pass);
      } catch (error) {
        report(faultKind(error));
      }
      const next =
        gapScan && !gapScan.complete
          ? INTERVAL_MS
          : Math.max(INTERVAL_MS, wait ?? 0);
      await clock.sleep(next, signal);
    }
  }

  const running = loop();
  return {
    async [Symbol.asyncDispose]() {
      stopping.abort();
      await running;
    },
  };
}
