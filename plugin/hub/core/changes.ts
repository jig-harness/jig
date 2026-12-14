/**
 * `changes(cursor, subscriptions)`: the change feed on the host protocol
 * ([design/control-plane.md § The change feed](../../../design/control-plane.md#the-change-feed)).
 *
 * An answer is signals, not data: each bump after the cursor, in order per
 * partition with no gap, as the target, its new version (the bump's
 * sequence number) and the kinds that moved, with a new cursor. A first
 * call, a cursor another hub sealed, one older than the change log keeps,
 * or one naming a log that was begun again, trimmed past it or holds fewer
 * bumps than it covers, is answered at once with a fresh cursor and
 * `resync`: the subscriber treats every subscribed target as moved in every
 * kind once. What the subscriptions gained since the cursor (a repository,
 * a queue, a target, a kind) is resynchronized the same way. When nothing
 * moved, the call is held, waiting on the change wait port, for the hold it
 * asks (at most 55 seconds), then answered with no change and the same
 * cursor. A host holds at most 32 calls at once, one of them only ever its
 * own credential's, so watch calls never shut out its scope call.
 *
 * A call opens by writing its hold. Host calls run on a connection that
 * fails at once on another writer's lock, so the hold write is tried again
 * in short pauses that leave the thread free, for at most a second within
 * the call's deadline; a lock that outlasts that is answered 409
 * `changes-busy` with a signed retry time of a second, so the host asks
 * again with the cursor it holds rather than resting as after a failure.
 * The release waits out a lock more briefly; one that still fails is
 * reported (`hub.changes.release-failed`), and the slot frees at the
 * call's deadline.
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
  addedTo,
  type CursorEntry,
  type CursorSeal,
  openChangesCursor,
  type Position,
  sameSubscribed,
  sealChangesCursor,
  subscribedOf,
} from "./change-cursor.ts";
import {
  inScope,
  MAX_HOLD_MS,
  type PartitionPlan,
  planPartitions,
  readChangesRequest,
  subscriptionKey,
  type TargetSubscription,
} from "./change-request.ts";
import type { WaitEnd } from "./change-wait.ts";
import { hostJson } from "./host-enrollment.ts";
import type { Authorized } from "./host-operations.ts";
import { hostPartition } from "./partitions.ts";
import { METRIC } from "./signals.ts";
import { CHANGES_BUSY_CODE } from "./host-wire.ts";
import type { HubPorts } from "./ports.ts";
import { codedResponse } from "./routes.ts";
import type { HubResponse } from "./serving.ts";
import type { StorageFailureCode } from "./storage.ts";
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
/** How long, in all, a call waits for another writer's lock before it takes its hold. */
const HOLD_TAKE_MS = 1_000;
/** The first pause between tries for the hold; each next one doubles, up to `HOLD_PAUSE_MAX_MS`. */
const HOLD_PAUSE_MS = 25;
const HOLD_PAUSE_MAX_MS = 200;
/** How long a call's release waits for a held lock: short, since the answer waits on it. */
const RELEASE_WAIT_MS = 300;
/** How soon a call refused for a held lock asks the host to try again: well inside the host's rest after a failure. */
export const CHANGES_RETRY_MS = 1_000;

type ChangesPorts = Pick<
  HubPorts,
  "storage" | "clock" | "changes" | "observability"
>;

export interface ChangesOptions {
  readonly ports: ChangesPorts;
  readonly identity: CursorSeal;
  /** The longest hold a call may ask; 55 seconds unless a test asks less. */
  readonly maxHoldMs?: number;
  /** How many calls one host may hold at once; `HELD_CALLS` unless a test asks fewer. */
  readonly heldCalls?: number;
  /** How long a call waits for a held lock before it takes its hold; `HOLD_TAKE_MS` unless a test asks less. */
  readonly holdTakeMs?: number;
}

/**
 * Runs `write`, trying again while another writer holds the database's
 * write lock (`busy`): in pauses that wait on the change wait port, so the
 * thread stays free, for at most `budgetMs` of pauses and never past
 * `latestAt`. The last failure stands when the lock outlasts that.
 */
async function whileBusy<T>(
  ports: ChangesPorts,
  context: UnitContext,
  budgetMs: number,
  latestAt: number,
  write: () => Promise<Outcome<T, StorageFailureCode>>,
): Promise<Outcome<T, StorageFailureCode>> {
  let pause = HOLD_PAUSE_MS;
  let waited = 0;
  for (;;) {
    const written = await write();
    if (written.ok || written.failure.code !== "busy") return written;
    const at = ports.clock.now() + pause;
    if (waited + pause > budgetMs || at > latestAt || context.signal.aborted)
      return written;
    // No partition: the wait is only a pause, which ends at `at`.
    // A wake may come early, so the pause is kept until `at` has passed.
    const began = ports.clock.now();
    let end: WaitEnd;
    do {
      end = await ports.changes.wait(context, [], at);
    } while (
      end === "moved" &&
      ports.clock.now() < at &&
      !context.signal.aborted
    );
    waited += Math.max(pause, ports.clock.now() - began);
    pause = Math.min(pause * 2, HOLD_PAUSE_MAX_MS);
  }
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
  // A tracker issue answers only under the queue its subscription named.
  const queue = plan.repository === null ? row.scope : null;
  const target = plan.targets.get(subscriptionKey(row.target, queue));
  return (
    target?.wants.some(
      ({ after, kinds }) =>
        row.seq > after &&
        (kinds === null || row.kinds.some((kind) => kinds.includes(kind))),
    ) ?? false
  );
}

/**
 * Whether the log no longer holds every bump after `from`: another log (one
 * begun again has another id), one that holds fewer bumps than the cursor
 * covers, or one trimmed past it.
 */
function lost(from: Position, head: Position, first: number | null): boolean {
  if (from.log !== "" && from.log !== head.log) return true;
  if (from.seq > head.seq) return true;
  return from.seq < head.seq && (first === null || first > from.seq + 1);
}

function filters(plan: PartitionPlan) {
  return {
    ...(plan.scope
      ? {}
      : {
          targets: [
            ...new Set([...plan.targets.values()].map((one) => one.target)),
          ],
        }),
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
    head = { log: held?.log ?? "", seq: held?.seq ?? 0 };
    if (page === 0 && lost(from, head, read.value.first))
      return ok({ expired: true });
    const rows = read.value.changes;
    const changes = rows.filter((row) => matches(plan, row));
    const last = rows.at(-1)?.seq ?? after;
    if (rows.length < limit)
      return ok({
        expired: false,
        position: { log: head.log, seq: Math.max(head.seq, last) },
        changes,
        more: false,
      });
    after = last;
    if (changes.length > 0)
      return ok({
        expired: false,
        position: { log: head.log, seq: last },
        changes,
        more: true,
      });
  }
  return ok({
    expired: false,
    position: { log: head.log, seq: after },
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
  return ok({ log: held?.log ?? "", seq: held?.seq ?? 0 });
}

/** One bump as the answer names it. */
function named(plan: PartitionPlan, row: ChangeRow) {
  const at = { version: row.seq, kinds: row.kinds as readonly ChangeKind[] };
  if (plan.repository !== null && row.target.startsWith("issue:"))
    return {
      kind: "issue",
      repository: plan.repository,
      issue: Number(row.target.slice("issue:".length)),
      ...at,
    };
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

/** What the subscriber treats as moved in every kind once. */
interface Resync {
  readonly repositories: string[];
  readonly queues: string[];
  readonly targets: TargetSubscription["named"][];
}

interface Reading {
  readonly positions: Map<string, Position>;
  readonly changes: ReturnType<typeof named>[];
  readonly resync: Resync;
  more: boolean;
  /** When the oldest bump the reading carries was made; null when it carries none. */
  oldestAt: number | null;
}

/** Adds what `plan` gained over the cursor's subscription there (`entry`) to `resync`. */
function gained(
  resync: Resync,
  plan: PartitionPlan,
  entry: CursorEntry | undefined,
): void {
  const added = addedTo(plan, entry?.subscribed);
  if (added.repository !== null) resync.repositories.push(added.repository);
  resync.queues.push(...added.queues);
  resync.targets.push(...added.targets.map((target) => target.named));
}

const resyncing = (resync: Resync) =>
  resync.repositories.length + resync.queues.length + resync.targets.length > 0;

/** Reads one partition into `reading`, within its budget; false when its log lost bumps after the cursor. */
async function readOne(
  ports: ChangesPorts,
  context: UnitContext,
  plan: PartitionPlan,
  entry: CursorEntry | undefined,
  reading: Reading,
): Promise<Outcome<boolean>> {
  gained(reading.resync, plan, entry);
  if (entry === undefined) {
    const head = await headOf(ports, context, plan.partition);
    if (!head.ok) return head;
    reading.positions.set(plan.partition, head.value);
    return ok(true);
  }
  const budget = MOST_CHANGES - reading.changes.length;
  if (budget === 0) {
    reading.positions.set(plan.partition, entry.position);
    reading.more = true;
    return ok(true);
  }
  const limit = Math.min(PAGE, budget);
  const scan = await scanPartition(ports, context, plan, entry.position, limit);
  if (!scan.ok) return scan;
  if (scan.value.expired) return ok(false);
  reading.positions.set(plan.partition, scan.value.position);
  reading.changes.push(...scan.value.changes.map((row) => named(plan, row)));
  for (const row of scan.value.changes)
    reading.oldestAt = Math.min(reading.oldestAt ?? row.at, row.at);
  reading.more ||= scan.value.more;
  return ok(true);
}

/** Reads every partition from its cursor entry; null when any partition's log lost bumps after it. */
async function readAll(
  ports: ChangesPorts,
  context: UnitContext,
  plans: readonly PartitionPlan[],
  from: ReadonlyMap<string, CursorEntry>,
): Promise<Outcome<Reading | null>> {
  const reading: Reading = {
    positions: new Map(),
    changes: [],
    resync: { repositories: [], queues: [], targets: [] },
    more: false,
    oldestAt: null,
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

/** Whether a reading has something to answer: bumps, something to resynchronize, or more to give. */
const answerable = (reading: Reading) =>
  reading.changes.length > 0 || resyncing(reading.resync) || reading.more;

/** A reading's answer fields: its bumps, what it added, and whether more wait. */
const fieldsOf = (reading: Reading) => ({
  changes: reading.changes,
  ...(resyncing(reading.resync)
    ? { resync: { code: "subscription-added", ...reading.resync } }
    : {}),
  ...(reading.more ? { more: true } : {}),
});

/** Whether the call subscribes to exactly what its cursor sealed. */
function sameSubscriptions(
  plans: readonly PartitionPlan[],
  from: ReadonlyMap<string, CursorEntry>,
): boolean {
  return (
    plans.length === from.size &&
    plans.every((plan) => {
      const entry = from.get(plan.partition);
      return (
        entry !== undefined &&
        sameSubscribed(entry.subscribed, subscribedOf(plan))
      );
    })
  );
}

/** Which credential holds a call: the watch credential, or the host's own. */
function credentialKind(auth: Authorized): "host" | "watch" {
  return auth.kind === "watch" ? "watch" : "host";
}

/** Serves `changes` for an authorized host or watch credential. */
export function hostChanges(options: ChangesOptions) {
  const { ports, identity } = options;
  const maxHoldMs = options.maxHoldMs ?? MAX_HOLD_MS;
  const cap = options.heldCalls ?? HELD_CALLS;
  const holdTakeMs = options.holdTakeMs ?? HOLD_TAKE_MS;
  /** The calls this process holds now, per kind of credential. */
  const holding = { host: 0, watch: 0 };
  const sample = (
    context: UnitContext,
    name: string,
    value: number,
    labels: Readonly<Record<string, string>> = {},
  ) =>
    ports.observability.metric(context, {
      name,
      value,
      at: ports.clock.now(),
      labels,
    });
  const held = (context: UnitContext, kind: "host" | "watch", by: number) => {
    holding[kind] = Math.max(0, holding[kind] + by);
    sample(context, METRIC.changesHeld, holding[kind], { kind });
  };
  /** Waits for a bump in `partitions` until `untilAt`, counting a wake-up. */
  const wake = async (
    context: UnitContext,
    partitions: readonly string[],
    untilAt: number,
  ): Promise<WaitEnd> => {
    const end = await ports.changes.wait(context, partitions, untilAt);
    if (end === "moved") sample(context, METRIC.changesWakeups, 1);
    return end;
  };
  /**
   * An answer that names bumps: the time from the oldest bump to the
   * answer, and, after the call was held and woken, the wake's latency,
   * which leaves out the hold the call asked for.
   */
  const delivered = (
    context: UnitContext,
    reading: Reading,
    woken: boolean,
  ) => {
    if (reading.oldestAt === null) return;
    const since = Math.max(0, ports.clock.now() - reading.oldestAt);
    sample(context, METRIC.changeToHostMs, since);
    if (woken) sample(context, METRIC.changesWakeMs, since);
  };

  const answer = async (
    auth: Authorized,
    plans: readonly PartitionPlan[],
    positions: ReadonlyMap<string, Position>,
    fields: Record<string, unknown>,
  ) => {
    const entries = new Map<string, CursorEntry>();
    for (const plan of plans) {
      const position = positions.get(plan.partition);
      if (position !== undefined)
        entries.set(plan.partition, {
          position,
          subscribed: subscribedOf(plan),
        });
    }
    return ok(
      hostJson({
        cursor: await sealChangesCursor(
          identity,
          auth.host,
          ports.clock.now(),
          entries,
        ),
        ...fields,
      }),
    );
  };

  /** Resynchronizes every partition: a first call, or a cursor that cannot continue. */
  async function fresh(
    context: UnitContext,
    auth: Authorized,
    plans: readonly PartitionPlan[],
    code: ResyncCode,
  ): Promise<Outcome<HubResponse>> {
    if (code === "cursor-expired")
      sample(context, METRIC.changesCursorExpired, 1);
    const read = await readAll(ports, context, plans, new Map());
    if (!read.ok) return read;
    const reading = read.value;
    return answer(auth, plans, reading?.positions ?? new Map(), {
      changes: [],
      resync: { code, ...reading?.resync },
    });
  }

  async function hold(
    context: UnitContext,
    auth: Authorized,
    plans: readonly PartitionPlan[],
    cursor: string,
    from: ReadonlyMap<string, CursorEntry>,
    holdMs: number,
  ): Promise<Outcome<HubResponse>> {
    const untilAt = Math.min(
      ports.clock.now() + holdMs,
      context.deadlineAt - ANSWER_MARGIN_MS,
    );
    const partitions = plans.map((plan) => plan.partition);
    /** How the last wait ended; null before the first. */
    let end: WaitEnd | null = null;
    for (;;) {
      const read = await readAll(ports, context, plans, from);
      if (!read.ok) return read;
      const reading = read.value;
      if (reading === null)
        return fresh(context, auth, plans, "cursor-expired");
      if (answerable(reading)) {
        delivered(context, reading, end === "moved");
        return answer(auth, plans, reading.positions, fieldsOf(reading));
      }
      const over = end === "elapsed" || ports.clock.now() >= untilAt;
      if (over || context.signal.aborted)
        return sameSubscriptions(plans, from)
          ? ok(hostJson({ cursor, changes: [] }))
          : answer(auth, plans, reading.positions, { changes: [] });
      end = await wake(context, partitions, untilAt);
    }
  }

  /**
   * Takes one of the host's held calls for `holder`, waiting out another
   * writer's lock for at most `holdTakeMs`: null when taken, else the
   * refusal to answer (the host's calls all held, or a lock that outlasted
   * the wait).
   */
  async function takeHold(
    context: UnitContext,
    auth: Authorized,
    partition: string,
    holder: string,
  ): Promise<Outcome<HubResponse | null>> {
    // One slot is the host credential's alone: its scope call always fits.
    const kind = credentialKind(auth);
    const taken = await whileBusy(
      ports,
      context,
      holdTakeMs,
      context.deadlineAt - ANSWER_MARGIN_MS,
      () =>
        ports.storage.run(context, partition, takeChangeHold, {
          holder,
          kind,
          now: ports.clock.now(),
          until: context.deadlineAt,
          cap,
          watchCap: cap - 1,
        }),
    );
    if (!taken.ok)
      return taken.failure.code === "busy"
        ? ok(
            codedResponse(
              409,
              CHANGES_BUSY_CODE,
              "the hub could not take this call's hold: another writer held the database's write lock",
              CHANGES_RETRY_MS,
            ),
          )
        : taken;
    if (taken.value.taken) {
      held(context, kind, 1);
      return ok(null);
    }
    // The signed refusal names when the hub's next slot for this call
    // frees, so the caller rests at least that long rather than to the
    // transport's own fallback.
    const freeAt = taken.value.freeAt;
    return ok(
      codedResponse(
        429,
        "too-many-held-calls",
        kind === "watch"
          ? `this host already holds ${cap} changes calls, or ${cap - 1} with its watch credential`
          : `this host already holds ${cap} changes calls`,
        freeAt === null ? undefined : Math.max(0, freeAt - ports.clock.now()),
      ),
    );
  }

  /**
   * Releases `holder`'s held call, even when the unit stopped: the slot is
   * this call's alone. A lock is waited out briefly, so the answer is not
   * held back long; a release that still fails is reported, and the slot
   * frees at the call's deadline.
   */
  async function release(
    context: UnitContext,
    partition: string,
    holder: string,
  ): Promise<void> {
    const releasing = { ...context, signal: new AbortController().signal };
    const released = await whileBusy(
      ports,
      releasing,
      RELEASE_WAIT_MS,
      Number.POSITIVE_INFINITY,
      () =>
        ports.storage.run(releasing, partition, releaseChangeHold, { holder }),
    );
    if (!released.ok)
      ports.observability.event(context, {
        name: "hub.changes.release-failed",
        at: ports.clock.now(),
        code: released.failure.code,
        fields: { partition, reason: released.failure.reason },
      });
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
    const refused = await takeHold(context, auth, partition, holder);
    if (!refused.ok) return refused;
    if (refused.value !== null) return ok(refused.value);
    const kind = credentialKind(auth);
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
        opened.entries,
        request.holdMs,
      );
    } finally {
      await release(context, partition, holder);
      held(context, kind, -1);
    }
  };
}
