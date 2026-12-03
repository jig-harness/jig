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
import { queueTarget } from "./world-operations.ts";
import { finishWorldInventory } from "./world-read-write.ts";
import type { WorldReader } from "./world-reader.ts";
import { drift, keepRead, type WorldJobPorts } from "./world-refresh.ts";

const INVENTORY_MS = 15 * 60_000;
const PAGE_LIMIT = 500;

type Progress = {
  readonly startedAt: number;
  readonly cursor: string | null;
  readonly seen: readonly string[];
};
type PageResult =
  | Outcome<{ readonly done: boolean }>
  | { readonly ok: false; readonly failure: OutboundFailure };

/**
 * Read one page under the queue's shared read lease. Both the sweep and
 * host read-throughs advance the same durable cursor, including across requests.
 */
export async function stepWorldInventory(
  ports: WorldJobPorts,
  reader: WorldReader,
  context: UnitContext,
  team: string,
  completedSince?: number,
): Promise<PageResult> {
  const job = queueTarget(team);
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
  const advanced = await inventoryPage(ports, reader, context, team, progress);
  if (advanced.ok && advanced.value === null)
    return completeInventory(ports, context, job, holder);
  // Release the queue checkpoint on a normal refusal, retaining its cursor.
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

async function takeCheckpoint(
  ports: WorldJobPorts,
  context: UnitContext,
  job: string,
): Promise<Outcome<{ holder: string; progress: Progress }>> {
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
  const stored = taken.value.progress as Progress | null;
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
  progress: Progress,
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
  progress: Progress,
): Promise<
  | Outcome<Progress | null>
  | { readonly ok: false; readonly failure: OutboundFailure }
> {
  const at = ports.clock.now();
  const page = await reader.inventory(context, team, progress.cursor);
  if (!page.ok) return page;
  const next = page.value.next;
  if (
    next !== null &&
    (progress.seen.length >= PAGE_LIMIT || progress.seen.includes(next))
  )
    return failed(
      "invalid",
      "the Linear inventory cursor repeated or exceeded its cap",
    );

  const saved = await keepRead(
    ports,
    context,
    DIRECTORY_PARTITION,
    page.value.writes,
    at,
    true,
  );
  if (!saved.ok) return saved;
  if (next !== null)
    return ok({ ...progress, cursor: next, seen: [...progress.seen, next] });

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
