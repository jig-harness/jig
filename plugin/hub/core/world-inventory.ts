import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import type { OutboundFailure } from "../../shared/outbound/failure.ts";
import {
  finishJob,
  readJob,
  saveJobProgress,
  takeJobLease,
} from "./operations.ts";
import { DIRECTORY_PARTITION } from "./partitions.ts";
import type { UnitContext } from "./unit.ts";
import { queueTarget, type TargetWrite } from "./world-operations.ts";
import { finishWorldInventory } from "./world-read-write.ts";
import type { WorldReader } from "./world-reader.ts";
import { drift, keepRead, type WorldJobPorts } from "./world-refresh.ts";

/** How long a stopped inventory may be resumed before it starts again. */
const INVENTORY_MS = 15 * 60_000;
const PAGE_LIMIT = 500;

export type InventoryProgress = {
  readonly startedAt: number;
  readonly cursor: string | null;
  readonly seen: readonly string[];
};
export type PageResult =
  | Outcome<{ readonly done: boolean }>
  | { readonly ok: false; readonly failure: OutboundFailure };

/** One page of a checkpointed inventory: the next progress, or null after the last page. */
export type InventoryStep = (
  progress: InventoryProgress,
) => Promise<
  | Outcome<InventoryProgress | null>
  | { readonly ok: false; readonly failure: OutboundFailure }
>;

/**
 * Read one page of the inventory `job` under its durable checkpoint, done
 * once one finished since `completedSince`. Both the sweep and host
 * read-throughs advance the same cursor, including across requests.
 */
export async function stepInventory(
  ports: WorldJobPorts,
  context: UnitContext,
  job: string,
  completedSince: number | undefined,
  page: InventoryStep,
): Promise<PageResult> {
  if (completedSince !== undefined) {
    const prior = await ports.storage.run(
      context,
      DIRECTORY_PARTITION,
      readJob,
      { job },
    );
    if (!prior.ok) return prior;
    if ((prior.value?.finishedAt ?? -1) >= completedSince)
      return ok({ done: true });
  }
  const taken = await takeCheckpoint(ports, context, job);
  if (!taken.ok) return taken;
  const { holder, progress } = taken.value;
  const advanced = await page(progress);
  if (advanced.ok && advanced.value === null)
    return completeInventory(ports, context, job, holder);
  // Release the checkpoint on a normal refusal, retaining its cursor.
  const saved = await rememberPage(
    ports,
    context,
    job,
    holder,
    advanced.ok ? (advanced.value ?? progress) : progress,
  );
  if (!saved.ok) return saved;
  return advanced.ok ? ok({ done: false }) : advanced;
}

/** Read one page of team `team`'s issue inventory under the queue's checkpoint. */
export function stepWorldInventory(
  ports: WorldJobPorts,
  reader: WorldReader,
  context: UnitContext,
  team: string,
  completedSince?: number,
): Promise<PageResult> {
  return stepInventory(
    ports,
    context,
    queueTarget(team),
    completedSince,
    (progress) => inventoryPage(ports, reader, context, team, progress),
  );
}

/**
 * Keep one page's writes as read at `at` and advance the cursor past it:
 * the next progress, or null after the last page. A cursor seen before, or
 * one past `limit` pages, fails as `overCap` says.
 */
export async function keepPage(
  ports: WorldJobPorts,
  context: UnitContext,
  progress: InventoryProgress,
  page: {
    readonly writes: readonly TargetWrite[];
    readonly next: string | null;
  },
  at: number,
  limit: number,
  overCap:
    | { readonly ok: false; readonly failure: OutboundFailure }
    | Outcome<never>,
): Promise<
  | Outcome<InventoryProgress | null>
  | { readonly ok: false; readonly failure: OutboundFailure }
> {
  const { next } = page;
  if (
    next !== null &&
    (progress.seen.length >= limit || progress.seen.includes(next))
  )
    return overCap;
  const saved = await keepRead(
    ports,
    context,
    DIRECTORY_PARTITION,
    page.writes,
    at,
    true,
  );
  if (!saved.ok) return saved;
  return ok(
    next === null
      ? null
      : { ...progress, cursor: next, seen: [...progress.seen, next] },
  );
}

async function takeCheckpoint(
  ports: WorldJobPorts,
  context: UnitContext,
  job: string,
): Promise<Outcome<{ holder: string; progress: InventoryProgress }>> {
  const now = ports.clock.now();
  const holder = crypto.randomUUID();
  const taken = await ports.storage.run(
    context,
    DIRECTORY_PARTITION,
    takeJobLease,
    {
      job,
      holder,
      now,
      leaseMs: Math.max(1, context.deadlineAt - now),
    },
  );
  if (!taken.ok) return taken;
  if (!taken.value.taken)
    return failed("lease-lost", "the Linear inventory checkpoint is held");
  const stored = taken.value.progress as InventoryProgress | null;
  const progress =
    stored && now - stored.startedAt < INVENTORY_MS
      ? stored
      : { startedAt: now, cursor: null, seen: [] };
  return ok({ holder, progress });
}

async function completeInventory(
  ports: WorldJobPorts,
  context: UnitContext,
  job: string,
  holder: string,
): Promise<PageResult> {
  const ended = await ports.storage.run(
    context,
    DIRECTORY_PARTITION,
    finishJob,
    { job, holder, now: ports.clock.now() },
  );
  if (!ended.ok) return ended;
  return ended.value.finished
    ? ok({ done: true })
    : failed("lease-lost", "the inventory checkpoint changed");
}

async function rememberPage(
  ports: WorldJobPorts,
  context: UnitContext,
  job: string,
  holder: string,
  progress: InventoryProgress,
): Promise<Outcome<void>> {
  const saved = await ports.storage.run(
    context,
    DIRECTORY_PARTITION,
    saveJobProgress,
    {
      job,
      holder,
      now: ports.clock.now(),
      leaseMs: 1,
      release: true,
      progress,
    },
  );
  if (!saved.ok) return saved;
  return saved.value.saved
    ? ok(undefined)
    : failed("lease-lost", "the inventory checkpoint changed");
}

async function inventoryPage(
  ports: WorldJobPorts,
  reader: WorldReader,
  context: UnitContext,
  team: string,
  progress: InventoryProgress,
): Promise<
  | Outcome<InventoryProgress | null>
  | { readonly ok: false; readonly failure: OutboundFailure }
> {
  const at = ports.clock.now();
  const page = await reader.inventory(context, team, progress.cursor);
  if (!page.ok) return page;
  const kept = await keepPage(
    ports,
    context,
    progress,
    page.value,
    at,
    PAGE_LIMIT,
    failed(
      "invalid",
      "the Linear inventory cursor repeated or exceeded its cap",
    ),
  );
  if (!kept.ok || kept.value !== null) return kept;

  const finish = await finishWorldInventory(
    ports,
    context,
    team,
    progress.startedAt,
  );
  if (!finish.ok) return finish;
  drift(ports, context, DIRECTORY_PARTITION, finish.value.removed.length);
  return ok(null);
}
