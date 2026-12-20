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

function gapOf(
  since: number,
  floor: number,
  capped: boolean,
  failures: number,
) {
  if (since < floor) return "delivery-log-expired";
  if (capped) return "delivery-log-page-limit";
  return failures > 0 ? "redelivery-failed" : undefined;
}

/** Add a page without counting an overlapping delivery twice or accepting
 * a page that would make the cutoff unsafe. */
function appendPage(
  entries: DeliveryEntry[],
  seen: Set<number>,
  page: readonly DeliveryEntry[],
  since: number,
) {
  for (const entry of page) {
    if (seen.has(entry.id)) continue;
    if (entry.at > (entries.at(-1)?.at ?? Infinity)) return "invalid";
    if (entry.at < since) return "reached";
    seen.add(entry.id);
    entries.push(entry);
  }
  return "more";
}

export function startDeliveryRepair(options: RepairOptions): AsyncDisposable {
  const { clock, log, serving, repositoryId, onDefect } = options;
  const stopping = new AbortController();
  const { signal } = stopping;
  const report = (cause: string) =>
    onDefect({ stage: "repair", partition: "work", cause });

  /** Read the log in delivery order, including newer outcomes that may settle
   * an older original. A page limit is an explicit coverage gap. */
  async function readLog(since: number) {
    const entries: DeliveryEntry[] = [];
    const seen = new Set<number>();
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const result = await log.list(cursor, signal);
      if (!result.ok) {
        report(result.failure.code);
        return { waitMs: result.failure.waitMs };
      }
      const pageEnd = appendPage(entries, seen, result.value.entries, since);
      if (pageEnd === "invalid") {
        report("unordered-delivery-log");
        return { waitMs: null };
      }
      if (pageEnd === "reached") return { entries, capped: false };
      cursor = result.value.next;
      if (cursor === null) return { entries, capped: false };
    }
    return { entries, capped: true };
  }

  async function redeliver(
    pending: readonly Failure[],
  ): Promise<number | null> {
    for (const { newest } of pending.slice(0, MAX_REDELIVERIES)) {
      if (signal.aborted || !serving()) break;
      const answer = await log.redeliver(newest.id, signal, () =>
        options.reserveAttempt(newest.guid),
      );
      if (!answer.ok) {
        report(answer.failure.code);
        return answer.failure.waitMs;
      }
      await clock.sleep(SEND_SPACING_MS, signal);
    }
    return null;
  }

  async function checkpoint(now: number): Promise<number | undefined> {
    const saved = options.through();
    if (saved !== undefined) return saved;
    const initial = now - INITIAL_LOOKBACK_MS;
    if ((await options.advance(initial)).ok) return initial;
    report("repair-checkpoint-refused");
    return undefined;
  }

  /** Advance only after both parts of the inventory are read, if the log
   * could not account for the whole interval. */
  let scanThrough: number | undefined;

  async function finish(cutoff: number, gap: string | undefined) {
    if (gap !== undefined) {
      report(gap);
      scanThrough ??= cutoff;
      if (!(await options.scanRepository(signal))) return;
      cutoff = scanThrough;
      scanThrough = undefined;
    }
    if (!signal.aborted && serving()) {
      if (!(await options.advance(cutoff)).ok)
        report("repair-checkpoint-refused");
    }
  }

  async function pass(): Promise<number | null> {
    if (!serving() || !(await options.ready())) return null;
    const now = clock.wallMs();
    const since = await checkpoint(now);
    if (since === undefined || !serving()) return null;
    const cutoff = now - LOG_SETTLE_MS;
    const floor = now - RETENTION_MS;
    const page = await readLog(Math.max(since, floor));
    if (!("entries" in page)) return page.waitMs;
    const failures = collect(page.entries, repositoryId, cutoff);
    const { pending, waiting } = toRetry(failures, now, options.lastAttempt);
    if (pending.length > 0) return await redeliver(pending);
    if (waiting) return null;

    const gap = gapOf(since, floor, page.capped, failures.length);
    if (
      gap !== undefined ||
      scanThrough !== undefined ||
      cutoff - since >= CHECKPOINT_MS
    )
      await finish(
        cutoff,
        gap ??
          (scanThrough === undefined
            ? undefined
            : "delivery-gap-scan-incomplete"),
      );
    return null;
  }

  async function loop() {
    while (!signal.aborted) {
      let wait: number | null = null;
      try {
        wait = await pass();
      } catch (error) {
        report(faultKind(error));
      }
      await clock.sleep(Math.max(INTERVAL_MS, wait ?? 0), signal);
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
