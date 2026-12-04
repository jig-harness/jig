/**
 * `changes(cursor, subscriptions)`: the change feed on the host protocol
 * ([design/control-plane.md § The change feed](../../../design/control-plane.md#the-change-feed)).
 *
 * An answer is signals, not data: each bump after the cursor, in order per
 * partition with no gap, as the target, its new version (the bump's
 * sequence number) and the kinds that moved, with a new cursor. A first
 * call, a cursor another hub sealed, one older than the change log keeps,
 * or one naming a log that was purged or rolled back, is answered at once
 * with a fresh cursor and `resync`: the subscriber treats every subscribed
 * target as moved in every kind once. A partition the subscriptions gained
 * since the cursor is resynchronized the same way. When nothing moved, the
 * call is held, waiting on the change wait port, for the hold it asks (at
 * most 55 seconds), then answered with no change and the same cursor. A
 * host holds at most 32 calls at once; the next is refused.
 */
import { ok, type Outcome } from "../../shared/outcome.ts";
import type { ChangeKind } from "./change-kinds.ts";
import {
  type ChangeRow,
  readChanges,
  releaseChangeHold,
  takeChangeHold,
} from "./change-operations.ts";
import {
  type CursorSeal,
  inScope,
  MAX_HOLD_MS,
  openChangesCursor,
  type PartitionPlan,
  type Position,
  planPartitions,
  readChangesRequest,
  sealChangesCursor,
  type TargetSubscription,
} from "./change-request.ts";
import type { WaitEnd } from "./change-wait.ts";
import { hostJson } from "./host-enrollment.ts";
import type { Authorized } from "./host-operations.ts";
import { hostPartition } from "./partitions.ts";
import type { HubPorts } from "./ports.ts";
import { codedResponse } from "./routes.ts";
import type { HubResponse } from "./serving.ts";
import type { UnitContext } from "./unit.ts";

/** The most calls one host holds at once: one for its scope, one per running drive pass. */
const HELD_CALLS = 32;
/** The most bumps one answer carries. */
const MOST_CHANGES = 1_000;
/** The most bumps one read of a partition returns. */
const PAGE = 500;
/** The most pages of bumps no subscription matched read before answering. */
const MOST_PAGES = 4;
/** How long before the unit's deadline a held call is answered. */
const ANSWER_MARGIN_MS = 1_000;

type ChangesPorts = Pick<HubPorts, "storage" | "clock" | "changes">;

export interface ChangesOptions {
  readonly ports: ChangesPorts;
  readonly identity: CursorSeal;
  /** The longest hold a call may ask; 55 seconds unless a test asks less. */
  readonly maxHoldMs?: number;
  /** How many calls one host may hold at once; `HELD_CALLS` unless a test asks fewer. */
  readonly heldCalls?: number;
}

/** Why the subscriber must treat targets as moved once. */
type ResyncCode = "first-call" | "cursor-expired" | "subscription-added";

/** What one partition's read found. */
type Scan =
  | { readonly expired: true }
  | {
      readonly expired: false;
      readonly position: Position;
      readonly changes: readonly ChangeRow[];
      readonly more: boolean;
    };

function matches(plan: PartitionPlan, row: ChangeRow): boolean {
  if (plan.scope) return true;
  const target = plan.targets.get(row.target);
  return (
    target !== undefined &&
    row.seq > target.after &&
    (target.kinds === null ||
      row.kinds.some((kind) => target.kinds?.includes(kind)))
  );
}

/** Whether the log no longer holds every bump after `from`: purged, rolled back or trimmed past it. */
function lost(from: Position, head: Position, first: number | null): boolean {
  if (from.epoch !== 0 && from.epoch !== head.epoch) return true;
  if (from.seq > head.seq) return true;
  return from.seq < head.seq && (first === null || first > from.seq + 1);
}

function filters(plan: PartitionPlan) {
  return {
    ...(plan.scope ? {} : { targets: [...plan.targets.keys()] }),
    ...(plan.queues === null ? {} : { scopes: [...plan.queues] }),
  };
}

async function scanPartition(
  ports: ChangesPorts,
  context: UnitContext,
  plan: PartitionPlan,
  from: Position,
  limit: number,
): Promise<Outcome<Scan>> {
  let after = from.seq;
  let head: Position = from;
  for (let page = 0; page < MOST_PAGES; page++) {
    const read = await ports.storage.run(context, plan.partition, readChanges, {
      after,
      limit,
      ...filters(plan),
    });
    if (!read.ok) return read;
    const held = read.value.head;
    head = { epoch: held?.startedAt ?? 0, seq: held?.seq ?? 0 };
    if (page === 0 && lost(from, head, read.value.first))
      return ok({ expired: true });
    const rows = read.value.changes;
    const changes = rows.filter((row) => matches(plan, row));
    const last = rows.at(-1)?.seq ?? after;
    if (rows.length < limit)
      return ok({
        expired: false,
        position: { epoch: head.epoch, seq: Math.max(head.seq, last) },
        changes,
        more: false,
      });
    after = last;
    if (changes.length > 0)
      return ok({
        expired: false,
        position: { epoch: head.epoch, seq: last },
        changes,
        more: true,
      });
  }
  return ok({
    expired: false,
    position: { epoch: head.epoch, seq: after },
    changes: [],
    more: true,
  });
}

/** Where a partition's log stands now: the position a fresh cursor takes. */
async function headOf(
  ports: ChangesPorts,
  context: UnitContext,
  partition: string,
): Promise<Outcome<Position>> {
  const read = await ports.storage.run(context, partition, readChanges, {
    after: Number.MAX_SAFE_INTEGER,
    limit: 1,
  });
  if (!read.ok) return read;
  const held = read.value.head;
  return ok({ epoch: held?.startedAt ?? 0, seq: held?.seq ?? 0 });
}

/** One bump as the answer names it. */
function named(plan: PartitionPlan, row: ChangeRow) {
  const at = { version: row.seq, kinds: row.kinds as readonly ChangeKind[] };
  if (plan.repository !== null)
    return {
      kind: "pull",
      repository: plan.repository,
      pull: Number(row.target.slice("pull:".length)),
      ...at,
    };
  return {
    kind: "linear",
    queue: row.scope,
    id: row.target.slice("linear:".length),
    ...at,
  };
}

/** What the subscriber treats as moved once: the resynchronized partitions' subscriptions. */
function resyncOf(code: ResyncCode, plans: readonly PartitionPlan[]) {
  const targets: TargetSubscription["named"][] = [];
  for (const plan of plans)
    for (const target of plan.targets.values()) targets.push(target.named);
  return {
    code,
    repositories: plans
      .filter((plan) => plan.scope && plan.repository !== null)
      .map((plan) => plan.repository),
    queues:
      plans.find((plan) => plan.scope && plan.queues !== null)?.queues ?? [],
    targets,
  };
}

interface Reading {
  readonly positions: Map<string, Position>;
  readonly changes: ReturnType<typeof named>[];
  readonly added: PartitionPlan[];
  more: boolean;
}

/** Reads one partition into `reading`, within its budget; false when its log lost bumps after `start`. */
async function readOne(
  ports: ChangesPorts,
  context: UnitContext,
  plan: PartitionPlan,
  start: Position | undefined,
  reading: Reading,
): Promise<Outcome<boolean>> {
  if (start === undefined) {
    const head = await headOf(ports, context, plan.partition);
    if (!head.ok) return head;
    reading.positions.set(plan.partition, head.value);
    reading.added.push(plan);
    return ok(true);
  }
  const budget = MOST_CHANGES - reading.changes.length;
  if (budget === 0) {
    reading.positions.set(plan.partition, start);
    reading.more = true;
    return ok(true);
  }
  const limit = Math.min(PAGE, budget);
  const scan = await scanPartition(ports, context, plan, start, limit);
  if (!scan.ok) return scan;
  if (scan.value.expired) return ok(false);
  reading.positions.set(plan.partition, scan.value.position);
  reading.changes.push(...scan.value.changes.map((row) => named(plan, row)));
  reading.more ||= scan.value.more;
  return ok(true);
}

/** Reads every partition from `from`; null when any partition's log lost bumps after it. */
async function readAll(
  ports: ChangesPorts,
  context: UnitContext,
  plans: readonly PartitionPlan[],
  from: ReadonlyMap<string, Position>,
): Promise<Outcome<Reading | null>> {
  const reading: Reading = {
    positions: new Map(),
    changes: [],
    added: [],
    more: false,
  };
  for (const plan of plans) {
    const read = await readOne(
      ports,
      context,
      plan,
      from.get(plan.partition),
      reading,
    );
    if (!read.ok) return read;
    if (!read.value) return ok(null);
  }
  return ok(reading);
}

/** Whether a reading has something to answer: bumps, an added partition, or more to give. */
const answerable = (reading: Reading) =>
  reading.changes.length > 0 || reading.added.length > 0 || reading.more;

/** A reading's answer fields: its bumps, the partitions it added, and whether more wait. */
const fieldsOf = (reading: Reading) => ({
  changes: reading.changes,
  ...(reading.added.length > 0
    ? { resync: resyncOf("subscription-added", reading.added) }
    : {}),
  ...(reading.more ? { more: true } : {}),
});

function samePartitions(
  plans: readonly PartitionPlan[],
  from: ReadonlyMap<string, Position>,
): boolean {
  return (
    plans.length === from.size &&
    plans.every((plan) => from.has(plan.partition))
  );
}

/** Serves `changes` for an authorized host or watch credential. */
export function hostChanges(options: ChangesOptions) {
  const { ports, identity } = options;
  const maxHoldMs = options.maxHoldMs ?? MAX_HOLD_MS;
  const cap = options.heldCalls ?? HELD_CALLS;

  const answer = async (
    auth: Authorized,
    positions: ReadonlyMap<string, Position>,
    fields: Record<string, unknown>,
  ) =>
    ok(
      hostJson({
        cursor: await sealChangesCursor(
          identity,
          auth.host,
          ports.clock.now(),
          positions,
        ),
        ...fields,
      }),
    );

  /** Resynchronizes every partition: a first call, or a cursor that cannot continue. */
  async function fresh(
    context: UnitContext,
    auth: Authorized,
    plans: readonly PartitionPlan[],
    code: ResyncCode,
  ): Promise<Outcome<HubResponse>> {
    const reading = await readAll(ports, context, plans, new Map());
    if (!reading.ok) return reading;
    return answer(auth, reading.value?.positions ?? new Map(), {
      changes: [],
      resync: resyncOf(code, plans),
    });
  }

  async function hold(
    context: UnitContext,
    auth: Authorized,
    plans: readonly PartitionPlan[],
    cursor: string,
    from: ReadonlyMap<string, Position>,
    holdMs: number,
  ): Promise<Outcome<HubResponse>> {
    const untilAt = Math.min(
      ports.clock.now() + holdMs,
      context.deadlineAt - ANSWER_MARGIN_MS,
    );
    const partitions = plans.map((plan) => plan.partition);
    let end: WaitEnd = "moved";
    for (;;) {
      const read = await readAll(ports, context, plans, from);
      if (!read.ok) return read;
      const reading = read.value;
      if (reading === null)
        return fresh(context, auth, plans, "cursor-expired");
      if (answerable(reading))
        return answer(auth, reading.positions, fieldsOf(reading));
      const over = end === "elapsed" || ports.clock.now() >= untilAt;
      if (over || context.signal.aborted)
        return samePartitions(plans, from)
          ? ok(hostJson({ cursor, changes: [] }))
          : answer(auth, reading.positions, { changes: [] });
      end = await ports.changes.wait(context, partitions, untilAt);
    }
  }

  return async (
    context: UnitContext,
    auth: Authorized,
    body: Record<string, unknown>,
  ): Promise<Outcome<HubResponse>> => {
    const request = readChangesRequest(body, maxHoldMs);
    if (!request)
      return ok(
        codedResponse(
          400,
          "invalid-changes",
          `changes needs scope or up to 50 targets, each a pull request or a Linear issue with an optional version and kinds, an optional cursor, and a hold of 0 to ${maxHoldMs} ms`,
        ),
      );
    if (request.targets.some((target) => !inScope(target, auth)))
      return ok(
        codedResponse(
          403,
          "outside-scope",
          "a subscribed target is outside the approved scope",
        ),
      );
    const plans = planPartitions(request, auth);
    if (plans.length === 0)
      return ok(
        codedResponse(
          400,
          "invalid-changes",
          "the subscriptions cover no repository or queue",
        ),
      );
    const opened = await openChangesCursor(
      identity,
      request.cursor,
      auth.host,
      ports.clock.now(),
    );
    if (opened.kind === "malformed")
      return ok(
        codedResponse(
          400,
          "invalid-cursor",
          "the cursor is not one this hub minted",
        ),
      );
    const holder = crypto.randomUUID();
    const partition = hostPartition(auth.host);
    const taken = await ports.storage.run(context, partition, takeChangeHold, {
      holder,
      now: ports.clock.now(),
      until: context.deadlineAt,
      cap,
    });
    if (!taken.ok) return taken;
    if (!taken.value.taken)
      return ok(
        codedResponse(
          429,
          "too-many-held-calls",
          `this host already holds ${cap} changes calls`,
        ),
      );
    try {
      if (opened.kind !== "open")
        return await fresh(
          context,
          auth,
          plans,
          opened.kind === "none" ? "first-call" : "cursor-expired",
        );
      return await hold(
        context,
        auth,
        plans,
        request.cursor ?? "",
        opened.positions,
        request.holdMs,
      );
    } finally {
      // Released even when the unit stopped: the slot is this call's alone.
      await ports.storage.run(
        { ...context, signal: new AbortController().signal },
        partition,
        releaseChangeHold,
        { holder },
      );
    }
  };
}
