/**
 * The served walk's reads of one tracker, team and person: one queue read,
 * the issues it names read by key in batches, and a change probe that lets
 * a tick reuse the previous reading whole.
 *
 * - **One queue read.** The issues assigned to the person, open, blocked and
 *   in progress, with each one's relations (and the other issue's state) and
 *   its parent (with its description), in one paged request where the
 *   adapter has `queueIssues`; otherwise the two assigned lists.
 * - **Batched lookups.** Every issue the walk reads by key goes through one
 *   loader: the reads one step of the walk asks for together leave as one
 *   paged request (per key where the adapter has none), and an issue read
 *   once is not read again in the tick. Where the adapter has
 *   `queueIssuesByKey` the request carries each issue's relations and parent
 *   too, so the walk does not read them issue by issue afterwards (`held`,
 *   `parentBody`); otherwise it is `poolIssues`.
 * - **The change probe.** The reading is kept between ticks (`pickup_reads`,
 *   under `<adapter>:<team>:queue:<identity>`). Where the adapter has
 *   `changedSince`, a tick asks once whether any issue the reading depended
 *   on, or any issue newly assigned to the person, changed since the
 *   reading; nothing changed reuses it whole, and a change re-reads the
 *   queue and only the issues that changed. Every `REREAD_MS` the reading is
 *   taken whole again, so a change the probe cannot see (a relation added
 *   between two issues that were not otherwise updated) is caught. A tick
 *   with no free slot (`headroom` false) can reuse a young queue without
 *   probing. Per-item answers used by needs and dependency checks still
 *   need the change check.
 * - **One read per tick.** Every repository of the machine file that names
 *   the same tracker, team and person is answered from the same view
 *   (`ServedViews`, kept for one tick).
 * - **A rate limit is a wall.** A read the machine's request budget refuses
 *   (`TrackerRateLimited`) leaves the view offline: the walk then runs over
 *   the kept reading alone, any read it would send fails the same way, and
 *   the walk reports the limit once (`served.ts`).
 */
import { coalesce } from "../../../shared/outbound/coalesce.ts";
import { isEpicPickup } from "../../../shared/epic-pickup.ts";
import { failed, ok, type Outcome } from "../../../shared/outcome.ts";
import { OutboundError } from "../../../shared/outbound/failure.ts";
import { cacheForTracker } from "./tracker-cache.ts";
import { type JudgedFacts, judgedFacts } from "./judged-facts.ts";
import { ended, within } from "./bounded.ts";
import type { FacetBound } from "./tracker-facets.ts";
import { failureText } from "../text.ts";
import { nativeQueueConfigKey, nativeSharedView } from "./native-view.ts";
import {
  snapshotOf,
  watched,
  type HeldIssue,
  type Snapshot,
} from "./queue-snapshot.ts";
import {
  isRateLimited,
  type TrackerRateLimited,
} from "../../../shared/outbound/budget.ts";
import {
  CANONICAL_STATES,
  type CanonicalState,
  type PoolIssue,
  type QueueParent,
  type Tracker,
  workingStates,
  isWorkingIssue,
  trackerStateMaps,
} from "../../../skills/do-item/scripts/lib/tracker/port.ts";
import type { PickupReads } from "../pickup-reads.ts";
import { isoFromMs, parseMs } from "../../../shared/time.ts";

/** How old a reading may be before it is taken whole again. */
export const REREAD_MS = 15 * 60_000;
/** How far before a full read the next probe looks, for the clocks of the host and the tracker. */
const SKEW_MS = 60_000;

export const SERVED_OPEN_STATES = ["triage", "backlog", "todo"] as const;
/** The states an epic waits in once its children are finished. */
export const PARKED_EPIC_STATES = ["in_review", "ops_pending"] as const;

export type { HeldIssue };

/** How the view was made, for the receipt and the tests. */
export type ViewSource = "kept" | "unchanged" | "changed" | "full" | "offline";

/** What the walk reads through. */
export interface ServedView {
  readonly source: ViewSource;
  readonly scope?: string;
  readonly bound?: FacetBound;
  /** A shared transport failure, with the kept reading still available. */
  readonly unavailable?: string | undefined;
  /** What the shared transport threw, which carries the failure's class. */
  readonly unavailableCause?: unknown;
  /** The refusal that left the view offline; `null` when it is online. */
  readonly limited: TrackerRateLimited | null;
  /** When the reading the view holds was taken. */
  readonly readAt: number;
  /** A changed key or a full refresh invalidates facts even without a native timestamp change. */
  metadataEpoch?(key: string): number;
  /** Membership can change without updating its former parent. */
  membershipEpoch?(): number;
  /** The tracker names no changed issues, so every reading is a whole one and says nothing of what moved. */
  readonly unprobed?: true | undefined;
  /** The assigned issues in the open states and the `blocked` state (the dispatch's queue). */
  open(): HeldIssue[];
  /** Every projected queue row, including epics outside the pickup states. */
  all?(): PoolIssue[];
  /** The assigned issues in progress. */
  progress(): PoolIssue[];
  /** One issue by key, from the tick's reads or in the next batch. */
  pool(key: string): Promise<PoolIssue | null>;
  raw?(
    key: string,
  ): Promise<
    | import("../../../skills/do-item/scripts/lib/tracker/port.ts").DispatchRawIssue
    | null
  >;
  /** What the queue read carried of an issue: its relations and parent. */
  held(key: string): HeldIssue | undefined;
  /** The parent the queue read carried with its description, by the parent's key. */
  parentBody(key: string): QueueParent | undefined;
  /** `read` once per key with the shared reading's bound, independently of caller projections. */
  once<T>(key: string, read: (bound?: FacetBound) => Promise<T>): Promise<T>;
  /** Keep a successful per-item answer until the change check or full refresh invalidates it. */
  itemFact?<T>(item: string, kind: string, read: () => Promise<T>): Promise<T>;
  /** Answers their own reader judges for freshness (`judged-facts.ts`). */
  readonly judged?: JudgedFacts;
  /** Keep the reading for the next tick. */
  save(): void;
}

/** The views of one tick, shared by its repositories. */
export type ServedViews = Map<string, Promise<ServedView>> & {
  /** The whole tick's bound, independent of a caller's facet-read allowance. */
  readonly bound?: FacetBound;
};

/**
 * The states the queue read asks for beyond the open ones: the tracker's
 * `blocked` state when the repository names one. An item in it is not a
 * pickup, but an epic in it still has children the walk may start.
 */
const blockedStates = (tracker: Tracker): CanonicalState[] =>
  trackerStateMaps(tracker).some((map) => map.blocked !== null)
    ? ["blocked"]
    : [];

/** Parked epics remain visible to acceptance after their children settle. */
export function servedOpenStates(tracker: Tracker): CanonicalState[] {
  return [
    ...SERVED_OPEN_STATES,
    ...blockedStates(tracker),
    ...PARKED_EPIC_STATES,
  ];
}

function pickupOpen(tracker: Tracker, issue: PoolIssue): boolean {
  const name = issue.state.name.trim().toLowerCase();
  const stateMatches = (state: CanonicalState) =>
    tracker
      .stateName(state, issue.nativeType ?? null)
      ?.trim()
      .toLowerCase() === name;
  return (
    !PARKED_EPIC_STATES.some(stateMatches) ||
    [...SERVED_OPEN_STATES, "blocked" as const].some(stateMatches)
  );
}

const keepOpen = (tracker: Tracker, issue: PoolIssue): boolean =>
  isEpicPickup(issue) || pickupOpen(tracker, issue);

/** The queue, read in one request where the adapter can. */
async function readQueue(
  tracker: Tracker,
  identity: string,
  bound?: FacetBound,
): Promise<{ open: HeldIssue[]; progress: PoolIssue[] }> {
  const options =
    bound === undefined
      ? undefined
      : { signal: bound.signal, deadline: bound.deadline };
  const bounded = <T>(read: Promise<T>): Promise<T> =>
    bound === undefined ? read : within(read, bound);
  const openStates = servedOpenStates(tracker);
  if (tracker.queueIssues === undefined) {
    const open = await bounded(
      tracker.assignedIssues(identity, openStates, options),
    );
    if (ended(bound))
      return Promise.reject(
        new OutboundError("unreachable", "stopped at the tick’s deadline"),
      );
    const progress = await bounded(
      tracker.assignedIssues(identity, workingStates(tracker), options),
    );
    return {
      open: open
        .filter((issue) => keepOpen(tracker, issue))
        .map((issue) => ({
          issue,
          relations: null,
          parent: undefined,
        })),
      progress: progress.filter(
        (issue) =>
          tracker.stateMaps === undefined || isWorkingIssue(tracker, issue),
      ),
    };
  }
  const working = workingStates(tracker);
  const read = await bounded(
    tracker.queueIssues(identity, [...openStates, ...working], options),
  );
  const open: HeldIssue[] = [];
  const progress: PoolIssue[] = [];
  for (const { relations, parent, ...issue } of read)
    if (isWorkingIssue(tracker, issue)) progress.push(issue);
    else if (keepOpen(tracker, issue)) open.push({ issue, relations, parent });
  return { open, progress };
}

/** How many reads of single issues a view sends at once. */
const IN_FLIGHT = 6;

/** A limit on the reads in flight: at most `size` at once, the rest queued in order. */
function semaphore(size: number) {
  let running = 0;
  const waiting: Array<() => void> = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (running >= size)
      await new Promise<void>((go) => {
        waiting.push(go);
      });
    running += 1;
    try {
      return await work();
    } finally {
      running -= 1;
      waiting.shift()?.();
    }
  };
}

type Gate = ReturnType<typeof semaphore>;

/** What a batch read carried of an issue besides the issue: handed on as the queue read's. */
type Carry = (key: string, held: HeldIssue) => void;

/** The read of one key waiting for its batch. */
interface Waiter {
  resolve: (v: PoolIssue | null) => void;
  reject: (e: unknown) => void;
}

type Batch = Map<string, Waiter>;

/** The keys of `batch` read on their own, one at a time. */
function readEach(
  tracker: Tracker,
  keys: Iterable<[string, Waiter]>,
  gate: Gate,
): Promise<unknown> {
  return Promise.all(
    [...keys].map(([key, waiter]) =>
      gate(() => tracker.poolIssue(key)).then(waiter.resolve, waiter.reject),
    ),
  );
}

/**
 * One batch read the tracker may refuse: `read` settles the batch and
 * answers true; a refusal by the rate limit refuses each key alike (true);
 * any other failure answers false, so the batch is read another way and one
 * bad issue fails only itself.
 */
async function settleBatch(
  batch: Batch,
  read: () => Promise<void>,
): Promise<boolean> {
  try {
    await read();
    return true;
  } catch (error) {
    if (!isRateLimited(error)) return false;
    for (const waiter of batch.values()) waiter.reject(error);
    return true;
  }
}

/** The batch with each issue's relations and parent, handed to `carry`; a key the batch did not hold is read on its own (it may have moved out of the team). */
async function readWithRelations(
  tracker: Tracker,
  batch: Batch,
  gate: Gate,
  carry: Carry,
): Promise<void> {
  const read =
    (await tracker.queueIssuesByKey?.([...batch.keys()])) ?? new Map();
  const alone: Array<[string, Waiter]> = [];
  for (const [key, waiter] of batch) {
    const found = read.get(key);
    if (found === undefined) {
      alone.push([key, waiter]);
      continue;
    }
    const { relations, parent, ...issue } = found;
    carry(key, { issue, relations, parent });
    waiter.resolve(issue);
  }
  await readEach(tracker, alone, gate);
}

/** The batch as pool issues alone. */
async function readPooled(tracker: Tracker, batch: Batch): Promise<void> {
  const read = (await tracker.poolIssues?.([...batch.keys()])) ?? new Map();
  for (const [key, waiter] of batch) waiter.resolve(read.get(key) ?? null);
}

/** A loader that gathers the keys asked for in one turn of the event loop into one read. */
function loader(
  tracker: Tracker,
  memo: Map<string, Promise<PoolIssue | null>>,
  refusal: () => unknown | null,
  gate: Gate,
  carry: Carry,
) {
  let queued: Batch = new Map();
  let scheduled = false;
  const flush = async () => {
    scheduled = false;
    const batch = queued;
    queued = new Map();
    if (
      tracker.queueIssuesByKey !== undefined &&
      (await settleBatch(batch, () =>
        readWithRelations(tracker, batch, gate, carry),
      ))
    )
      return;
    if (
      tracker.poolIssues !== undefined &&
      (await settleBatch(batch, () => readPooled(tracker, batch)))
    )
      return;
    await readEach(tracker, batch, gate);
  };
  return (key: string): Promise<PoolIssue | null> => {
    const kept = memo.get(key);
    if (kept !== undefined) return kept;
    const offline = refusal();
    const read =
      offline !== null
        ? Promise.reject(offline)
        : new Promise<PoolIssue | null>((resolve, reject) => {
            queued.set(key, { resolve, reject });
            if (!scheduled) {
              scheduled = true;
              setTimeout(() => void flush(), 0);
            }
          });
    memo.set(key, read);
    return read;
  };
}

interface Plan {
  bound?: FacetBound;
  source: ViewSource;
  snapshot: Snapshot | null;
  /** Keys whose kept reading no longer holds. */
  stale: ReadonlySet<string> | "all";
  since: string;
  watermarks?: Readonly<Record<string, string>> | undefined;
  boundaryRows?: Readonly<Record<string, ReadonlyArray<string>>> | undefined;
  limited: TrackerRateLimited | null;
  unavailable?: string;
  unavailableCause?: unknown;
  /** The last reading's judged answers, which a full reading keeps too. */
  judged?: Snapshot["judgedFacts"];
}

/** Read the change probe only while the tick can still use its result. */
async function changedSince(
  probe: NonNullable<Tracker["changedSince"]>,
  identity: string,
  kept: Snapshot,
  bound?: FacetBound,
) {
  if (ended(bound))
    return Promise.reject(
      new OutboundError("unreachable", "stopped at the tick’s deadline"),
    );
  const reading = probe(
    {
      since: kept.since,
      ...(kept.watermarks === undefined ? {} : { watermarks: kept.watermarks }),
      ...(kept.boundaryRows === undefined
        ? {}
        : { boundaryRows: kept.boundaryRows }),
      identity,
      keys: watched(kept),
    },
    bound?.signal,
  );
  return bound === undefined ? await reading : await within(reading, bound);
}

/** A full dispatcher may skip the queue probe unless it has per-item answers to verify. */
function canSkipProbe(headroom: boolean, kept: Snapshot): boolean {
  const answers = [kept.itemFacts, kept.judgedFacts];
  return (
    !headroom && answers.every((facts) => Object.keys(facts ?? {}).length === 0)
  );
}

/** Whether the kept reading serves, needs part re-read, or must be taken whole. */
async function plan(
  tracker: Tracker,
  identity: string,
  kept: Snapshot | null,
  nowMs: number,
  headroom: boolean,
  bound?: FacetBound,
): Promise<Plan> {
  const full: Plan = {
    source: "full",
    snapshot: null,
    stale: "all",
    since: isoFromMs(nowMs - SKEW_MS),
    limited: null,
  };
  if (kept === null || nowMs - kept.fullAt >= REREAD_MS) return full;
  if (canSkipProbe(headroom, kept))
    return {
      ...full,
      source: "kept",
      snapshot: kept,
      stale: new Set(),
      since: kept.since,
    };
  if (tracker.changedSince === undefined) return full;
  const answer = await changedSince(
    tracker.changedSince,
    identity,
    kept,
    bound,
  );
  if (!answer.complete) return full;
  if (answer.keys.length === 0)
    return {
      ...full,
      source: "unchanged",
      watermarks: answer.watermarks ?? kept.watermarks,
      boundaryRows: answer.boundaryRows ?? kept.boundaryRows,
      snapshot: kept,
      stale: new Set(),
      since: kept.since,
    };
  return {
    ...full,
    source: "changed",
    watermarks: answer.watermarks ?? kept.watermarks,
    boundaryRows: answer.boundaryRows ?? kept.boundaryRows,
    snapshot: kept,
    stale: new Set(answer.keys),
    since:
      answer.latest !== null && parseMs(answer.latest) > parseMs(kept.since)
        ? answer.latest
        : kept.since,
  };
}

/** The view over a kept reading alone, every read it would send refused with `limited`. */
function offlineView(
  tracker: Tracker,
  kept: Snapshot | null,
  limited: TrackerRateLimited,
): ServedView {
  return assemble(tracker, {
    source: "offline",
    snapshot: kept,
    stale: new Set(),
    since: kept?.since ?? "",
    limited,
  });
}

/** A scope failure refuses every missing fact alike, without another request. */
function offlineReason(p: Plan): unknown | null {
  if (ended(p.bound)) return new Error("stopped at the tick’s deadline");
  if (p.limited !== null) return p.limited;
  return p.unavailable === undefined ? null : new Error(p.unavailable);
}

function factReader(p: Plan, gate: Gate): ServedView["once"] {
  const reads = new Map<string, Promise<unknown>>();
  return <T>(
    key: string,
    read: (bound?: FacetBound) => Promise<T>,
  ): Promise<T> =>
    coalesce(reads, key, () =>
      p.source === "offline" || ended(p.bound)
        ? Promise.reject(
            offlineReason(p) ?? new Error("the issue service is offline"),
          )
        : p.bound === undefined
          ? gate(read)
          : within(
              gate(() => read(p.bound)),
              p.bound,
            ),
    ) as Promise<T>;
}

const itemKey = (key: string) =>
  key.toLowerCase().replace(/^([1-9]\d*)$/, "#$1");

/** Keep only facts the change check did not invalidate, and write through successful reads. */
function itemFactsOf(p: Plan, once: ServedView["once"], save: () => void) {
  const stale = p.stale === "all" ? null : new Set([...p.stale].map(itemKey));
  const facts = new Map(
    Object.entries(p.snapshot?.itemFacts ?? {}).filter(
      ([key]) => stale !== null && !stale.has(itemKey(key)),
    ),
  );
  return {
    read<T>(item: string, kind: string, read: () => Promise<T>): Promise<T> {
      const key = itemKey(item);
      return once(JSON.stringify(["item fact", key, kind]), async () => {
        const previous = facts.get(key);
        if (previous && Object.hasOwn(previous, kind))
          return previous[kind] as T;
        const value = await read();
        facts.set(key, { ...facts.get(key), [kind]: value });
        save();
        return value;
      });
    },
    saved: () => Object.fromEntries(facts),
  };
}

/** Seed one view from unchanged pool rows and the fresher assigned queue. */
function seedReading(
  p: Plan,
  open: HeldIssue[],
  progress: PoolIssue[],
  remember: (key: string, value: PoolIssue | null) => void,
  held: Map<string, HeldIssue>,
  parents: Map<string, QueueParent>,
): void {
  const kept = p.snapshot;
  if (kept !== null && p.stale !== "all")
    for (const [key, value] of Object.entries(kept.pool))
      if (!p.stale.has(key)) remember(key, value);
  for (const h of open) {
    held.set(h.issue.identifier, h);
    remember(h.issue.identifier, h.issue);
    if (h.parent) {
      parents.set(h.parent.issue.identifier, h.parent);
      remember(h.parent.issue.identifier, h.parent.issue);
    }
  }
  for (const issue of progress) remember(issue.identifier, issue);
}

/** Keep invalidations across unchanged ticks; a new full reading replaces them. */
function metadataVersions(p: Plan, nowMs: number) {
  const fullAt = p.source === "full" ? nowMs : (p.snapshot?.fullAt ?? nowMs);
  const versions = new Map(
    Object.entries(p.source === "full" ? {} : (p.snapshot?.revisions ?? {})),
  );
  if (p.stale !== "all")
    for (const key of p.stale) versions.set(itemKey(key), nowMs);
  return {
    fullAt,
    membershipAt:
      p.source === "changed" && p.stale !== "all" && p.stale.size > 0
        ? nowMs
        : (p.snapshot?.membershipAt ?? fullAt),
    epoch: (key: string) => versions.get(itemKey(key)) ?? fullAt,
    saved: () => Object.fromEntries(versions),
  };
}

function assemble(
  tracker: Tracker,
  p: Plan,
  queue?: { open: HeldIssue[]; progress: PoolIssue[] },
  save?: (s: Snapshot) => void,
  nowMs = 0,
): ServedView {
  const kept = p.snapshot;
  const versions = metadataVersions(p, nowMs);
  const open = queue?.open ?? kept?.open ?? [];
  const progress = queue?.progress ?? kept?.progress ?? [];
  const memo = new Map<string, Promise<PoolIssue | null>>();
  const resolved = new Map<string, PoolIssue | null>();
  const remember = (key: string, value: PoolIssue | null) => {
    resolved.set(key, value);
    memo.set(key, Promise.resolve(value));
  };
  const held = new Map<string, HeldIssue>();
  const parents = new Map<string, QueueParent>();
  seedReading(p, open, progress, remember, held, parents);
  const gate = semaphore(IN_FLIGHT);
  const load = loader(
    tracker,
    memo,
    () => offlineReason(p),
    gate,
    (key, h) => {
      // What the queue read carried of an issue is the fresher reading.
      if (!held.has(key)) held.set(key, h);
      if (h.parent) {
        if (!parents.has(h.parent.issue.identifier))
          parents.set(h.parent.issue.identifier, h.parent);
        // A reading already asked for (or kept) is the direct one; the
        // parent's projection never replaces it.
        if (!memo.has(h.parent.issue.identifier))
          remember(h.parent.issue.identifier, h.parent.issue);
      }
    },
  );
  const once = factReader(p, gate);
  const facts = itemFactsOf(p, once, () => view.save());
  const judged = judgedFacts(p.judged ?? kept?.judgedFacts, nowMs, () =>
    view.save(),
  );
  const readAt = queue === undefined ? (kept?.readAt ?? 0) : nowMs;
  const view: ServedView = {
    source: p.source,
    ...(p.bound === undefined ? {} : { bound: p.bound }),
    ...(p.unavailable === undefined
      ? {}
      : { unavailable: p.unavailable, unavailableCause: p.unavailableCause }),
    limited: p.limited,
    readAt,
    metadataEpoch: versions.epoch,
    membershipEpoch: () => versions.membershipAt,
    ...(tracker.changedSince === undefined ? { unprobed: true } : {}),
    open: () => open.filter(({ issue }) => pickupOpen(tracker, issue)),
    all: () => [...open.map(({ issue }) => issue), ...progress],
    progress: () => progress,
    async pool(key) {
      const value = await load(key);
      resolved.set(key, value);
      return value;
    },
    held: (key) => held.get(key),
    parentBody: (key) => parents.get(key),
    once,
    itemFact: facts.read,
    judged,
    save: () =>
      save?.({
        ...snapshotMarks(p, versions, readAt),
        open,
        progress,
        pool: Object.fromEntries(resolved),
        itemFacts: facts.saved(),
        judgedFacts: judged.saved(),
      }),
  };
  return view;
}

function snapshotMarks(
  p: Plan,
  versions: ReturnType<typeof metadataVersions>,
  readAt: number,
) {
  return {
    version: 1 as const,
    readAt,
    fullAt: versions.fullAt,
    revisions: versions.saved(),
    membershipAt: versions.membershipAt,
    watermarks: p.watermarks ?? p.snapshot?.watermarks,
    boundaryRows: p.boundaryRows ?? p.snapshot?.boundaryRows,
    since: p.since,
  };
}

const credentialScopes = new WeakMap<Tracker, string>();

/** Names the tracker an issue key belongs to: the adapter, its instance and its team. */
export function trackerScope(tracker: Tracker): string {
  return `${tracker.adapter}:${tracker.instance ?? ""}:${tracker.team}${credentialScopes.has(tracker) ? `:${credentialScopes.get(tracker)}` : ""}`;
}

/**
 * What the tracker's configuration makes of its issues: the state names and
 * the facet stores. Repositories that differ in either cannot share a reading.
 */
function configIdentity(tracker: Tracker): string {
  const states = trackerStateMaps(tracker)
    .map((map) => CANONICAL_STATES.map((state) => map[state]).join("|"))
    .join(";");
  return `${tracker.instance ?? ""}|${states}#${tracker.configKey ?? ""}`;
}

/**
 * The key a pool reading is kept under: the tracker, its configuration and
 * the settings that decide who made an item ready and what blocks it, so a
 * changed board or link mapping never reuses an earlier answer.
 */
export function poolScope(tracker: Tracker): string {
  return `${trackerScope(tracker)}#${configIdentity(tracker)}#${tracker.readinessKey ?? ""}`;
}

function queueCacheKey(
  adapter: Tracker["adapter"],
  team: string,
  identity: string,
  config: string,
): string {
  return `${adapter}:${team}:queue:${identity}:${config}`;
}

/** Read saved dependencies, preserving a corrupt snapshot as a probe failure. */
export function cachedNativeProbeKeysResult(
  adapter: Tracker["adapter"],
  instance: string,
  team: string,
  credential: string,
  identity: string,
  cache: { get(key: string): unknown },
): Outcome<string[], "unreadable"> {
  const fingerprint = `${instance}|#${nativeQueueConfigKey(credential)}`;
  const value = cache.get(queueCacheKey(adapter, team, identity, fingerprint));
  if (value === null || value === undefined) return ok([]);
  const snapshot = snapshotOf(value, adapter);
  return snapshot === null
    ? failed(
        "unreadable",
        `the saved ${adapter} queue for ${identity} is invalid`,
      )
    : ok(watched(snapshot));
}

/** The saved dependencies of one native person queue, for the scope's combined probe. */
function savedProbe(
  tracker: Tracker,
  identity: string,
  cache: PickupReads,
): {
  since: string;
  keys: string[];
  watermarks?: Readonly<Record<string, string>> | undefined;
  boundaryRows?: Readonly<Record<string, ReadonlyArray<string>>> | undefined;
} | null {
  const key = queueCacheKey(
    tracker.adapter,
    tracker.team,
    identity,
    configIdentity(tracker),
  );
  const snapshot = snapshotOf(cache.get<unknown>(key), tracker.adapter);
  return snapshot === null
    ? null
    : {
        since: snapshot.since,
        keys: watched(snapshot),
        watermarks: snapshot.watermarks,
        boundaryRows: snapshot.boundaryRows,
      };
}

/** The view of one tracker, team and person for this tick. */
async function openView(
  tracker: Tracker,
  identity: string,
  options: {
    nowMs: number;
    headroom: boolean;
    bound?: FacetBound;
    scopeIdentities?: readonly string[];
  },
  cache: PickupReads,
  shape?: string,
): Promise<ServedView> {
  const key = queueCacheKey(
    tracker.adapter,
    tracker.team,
    identity,
    configIdentity(tracker),
  );
  const previous = snapshotOf(cache.get<unknown>(key), tracker.adapter);
  const kept = previous?.shape === shape ? previous : null;
  const save = (s: Snapshot) =>
    cache.set(key, { ...s, ...(shape === undefined ? {} : { shape }) });
  let p: Plan;
  if (ended(options.bound))
    return failedView(
      tracker,
      kept,
      new OutboundError("unreachable", "stopped at the tick’s deadline"),
    );
  try {
    p = await plan(
      tracker,
      identity,
      kept,
      options.nowMs,
      options.headroom,
      options.bound,
    );
    if (options.bound !== undefined) p.bound = options.bound;
    p.judged = previous?.judgedFacts;
  } catch (error) {
    return failedView(tracker, kept, error);
  }
  if (ended(p.bound))
    return failedView(
      tracker,
      kept,
      new OutboundError("unreachable", "stopped at the tick’s deadline"),
    );
  if (p.source === "kept" || p.source === "unchanged")
    return assemble(tracker, p, undefined, save, options.nowMs);
  try {
    const queue = await readQueue(tracker, identity, p.bound);
    return assemble(tracker, p, queue, save, options.nowMs);
  } catch (error) {
    return failedView(tracker, kept, error);
  }
}

/** The view of a queue whose read failed: offline when rate limited, else unavailable. */
function failedView(
  tracker: Tracker,
  kept: Snapshot | null,
  error: unknown,
): ServedView {
  return isRateLimited(error)
    ? offlineView(tracker, kept, error)
    : unavailableView(tracker, kept, error);
}

/** The view of a queue whose read failed for a reason other than a rate limit. */
function unavailableView(
  tracker: Tracker,
  kept: Snapshot | null,
  error: unknown,
): ServedView {
  return assemble(tracker, {
    source: "offline",
    snapshot: kept,
    stale: new Set(),
    since: kept?.since ?? "",
    limited: null,
    unavailable: failureText(error),
    unavailableCause: error,
  });
}

/** The tick's view for `tracker` and `identity`, opened once and shared. */
export async function sharedView(
  views: ServedViews | undefined,
  tracker: Tracker,
  identity: string,
  options: {
    nowMs: number;
    headroom: boolean;
    bound?: FacetBound;
    scopeIdentities?: readonly string[];
  },
  cache: PickupReads,
): Promise<ServedView> {
  cache = cacheForTracker(tracker, cache);
  if (tracker.dispatchSource !== undefined)
    return nativeSharedView(views, tracker, identity, options, cache, {
      open: openView,
      probe: savedProbe,
      credential: (tracker, key) => credentialScopes.set(tracker, key),
    });
  const open = () => openView(tracker, identity, options, cache);
  if (views === undefined) return open();
  const key = `${tracker.adapter}:${tracker.team}:${identity}:${configIdentity(tracker)}`;
  return coalesce(views, key, open);
}
