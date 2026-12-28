/**
 * The reads of `/jig:plan-epic sweep`: a snapshot of each open epic, as
 * `fetchSnapshot` reads one, with the epics, their children and their
 * relations taken many per request where the tracker allows it
 * (`TrackerEpicReads`). A key a batch leaves out is read on its own, so a
 * snapshot is whole or the sweep fails.
 */

import type {
  EpicOutline,
  RelatedIssue,
} from "../../../../../../plugin/shared/tracker/epic-port.ts";
import type {
  FacetReadOptions,
  IssueRelation,
  PoolIssue,
} from "../../../../../../plugin/shared/tracker/port.ts";
import { readSignal } from "../../../../../../plugin/shared/tracker/facets/bounds.ts";
import type { IssueRef, Snapshot } from "./model.ts";
import {
  complete,
  type PlanTracker,
  type ReadContext,
  readOpsChecks,
  refOf,
  ShapeError,
  snapshotOf,
  unreadable,
} from "./tracker-read.ts";

/** Keys per batched read; an adapter whose requests hold fewer splits it further. */
const BATCH = 50;
/** Batched or single reads in flight at once. */
const CONCURRENT = 4;

/** An issue with its relations, or `null` when the tracker does not have it. */
type Read = { issue: PoolIssue; relations: IssueRelation[] } | null;

/**
 * The sweep's bound on all its reads: the moment they must end by, and the
 * check run before each. The bound reaches the adapter's batched reads too,
 * which page on inside one call.
 */
export interface SweepBound {
  /** Epoch milliseconds after which no read may start and no ranking is returned. */
  deadline: number;
  /** Throws once the sweep has taken too long. */
  tick: () => void;
}

/**
 * `read` over `items`, at most `CONCURRENT` at once. After a failure nothing
 * further starts, and the first failure is thrown once the rest have settled.
 */
async function bounded<T>(
  items: readonly T[],
  tick: () => void,
  read: (item: T) => Promise<void>,
): Promise<void> {
  const queue = items.values();
  const failures: unknown[] = [];
  const lane = async (): Promise<void> => {
    for (const item of queue) {
      if (failures.length > 0) return;
      try {
        tick();
        await read(item);
      } catch (error) {
        failures.push(error);
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENT }, lane));
  if (failures.length > 0) throw failures[0];
}

/** Every key of `keys`: in batches through `many`, and each key those leave out through `one`. */
async function readAll<Batched, Value>(
  keys: readonly string[],
  bound: SweepBound,
  many:
    | ((
        keys: ReadonlyArray<string>,
        options?: FacetReadOptions,
      ) => Promise<Map<string, Batched>>)
    | undefined,
  whole: (value: Batched) => Value,
  one: (key: string) => Promise<Value>,
): Promise<Map<string, Value>> {
  const out = new Map<string, Value>();
  if (many !== undefined) {
    const batches: string[][] = [];
    for (let i = 0; i < keys.length; i += BATCH)
      batches.push(keys.slice(i, i + BATCH));
    await bounded(batches, bound.tick, async (chunk) => {
      const answer = await many(chunk, { deadline: bound.deadline });
      bound.tick();
      for (const key of chunk) {
        const value = answer.get(key);
        if (value !== undefined) out.set(key, whole(value));
      }
    });
    bound.tick();
  }
  const left = keys.filter((key) => !out.has(key));
  await bounded(left, bound.tick, async (key) => {
    out.set(key, await one(key));
  });
  bound.tick();
  return out;
}

function readOutlines(
  tracker: PlanTracker,
  keys: readonly string[],
  bound: SweepBound,
): Promise<Map<string, EpicOutline>> {
  return readAll(
    keys,
    bound,
    tracker.epicOutlines?.bind(tracker),
    (outline: EpicOutline) => outline,
    async (key) => {
      const epic = await tracker.getIssue(key);
      if (epic === null) throw new ShapeError(`${key}: no such issue`);
      bound.tick();
      const children = await tracker.listChildren(key);
      return {
        description: epic.description ?? "",
        children: children.map((c) => c.identifier),
      };
    },
  );
}

function readRelated(
  tracker: PlanTracker,
  keys: readonly string[],
  bound: SweepBound,
): Promise<Map<string, Read>> {
  return readAll<RelatedIssue, Read>(
    keys,
    bound,
    tracker.relatedIssues?.bind(tracker),
    ({ relations, ...issue }) => ({ issue, relations }),
    async (key) => {
      const issue = await tracker.poolIssue(key, readSignal(bound));
      if (issue === null) return null;
      bound.tick();
      return { issue, relations: await tracker.listRelations(key) };
    },
  );
}

/** The children of one epic, each in pool form; one the tracker does not return, or returns in part, throws. */
function childrenOf(
  epic: string,
  outline: EpicOutline,
  read: ReadonlyMap<string, Read>,
): Map<string, PoolIssue> {
  if (new Set(outline.children).size !== outline.children.length)
    throw new ShapeError(`a child of ${epic} is listed twice`);
  return new Map(
    outline.children.map((key) => {
      const found = read.get(key);
      if (found === null || found === undefined)
        throw new ShapeError(
          `${key} is listed as a child of ${epic} but could not be read`,
        );
      return [key, complete(found.issue)];
    }),
  );
}

/**
 * A snapshot of each of `epics`, in their order. No read starts after the
 * bound's deadline, the batched reads are given it too, and the ranking is
 * refused when they finish past it.
 */
export async function fetchSnapshots(
  tracker: PlanTracker,
  epics: readonly PoolIssue[],
  ctx: ReadContext,
  bound: SweepBound,
): Promise<Snapshot[]> {
  const keys = epics.map((epic) => epic.identifier);
  const outlines = await readOutlines(tracker, keys, bound);
  const outlined = epics.map((epic) => ({
    epic,
    outline: outlines.get(epic.identifier) as EpicOutline,
  }));

  const childKeys = [
    ...new Set(outlined.flatMap(({ outline }) => outline.children)),
  ];
  const read = await readRelated(tracker, childKeys, bound);
  const relationsOf = new Map<string, IssueRelation[]>();
  // What a relation names may be another epic of the sweep, or its child.
  const refs = new Map<string, IssueRef>(
    epics.map((epic) => [epic.identifier, refOf(epic)]),
  );
  for (const [key, found] of read) {
    if (found === null) continue;
    relationsOf.set(key, found.relations);
    refs.set(key, refOf(found.issue));
  }
  const outside = [
    ...new Set([...relationsOf.values()].flat().map((r) => r.issue)),
  ].filter((key) => !refs.has(key));
  const pool = tracker.poolIssues?.bind(tracker);
  const outsideIssues = await readAll(
    outside,
    bound,
    pool === undefined
      ? undefined
      : (keys, opts) => pool(keys, readSignal(opts)),
    (issue) => issue,
    (key) => tracker.poolIssue(key, readSignal(bound)),
  );
  for (const [key, issue] of outsideIssues)
    refs.set(key, issue === null ? unreadable(key) : refOf(complete(issue)));

  const snapshots: Snapshot[] = [];
  for (const { epic, outline } of outlined) {
    const snap = snapshotOf(
      tracker,
      { ...epic, description: outline.description },
      {
        childIssues: childrenOf(epic.identifier, outline, read),
        relationsOf,
        outsideRefs: refs,
      },
      ctx,
    );
    await readOpsChecks(snap, ctx, bound.tick);
    snapshots.push(snap);
  }
  bound.tick();
  return snapshots;
}
