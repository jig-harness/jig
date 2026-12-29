/**
 * The change feed's cursor
 * ([design/control-plane.md § The change feed](../../../design/control-plane.md#the-change-feed)).
 *
 * A cursor is opaque to its subscriber. For each partition it covers it
 * names the log it read (each partition's change log has a random id from
 * its first bump, so a log begun again, after a purge or a restore from the
 * enrollment backup, is told apart), the last sequence number it covers,
 * and what the call subscribed to there: the scope, the host's queues, and
 * each target with its kinds. A call whose subscriptions reach beyond what
 * its cursor names is told to resynchronize what was added. The cursor is
 * sealed under the hub's identity key, so a cursor another hub minted does
 * not open here.
 */
import {
  CHANGE_KINDS,
  type ChangeKind,
  decodeKinds,
  encodeKinds,
} from "./change-kinds.ts";
import { type PartitionPlan, subscriptionKey } from "./change-request.ts";
import { asObject } from "./host-wire.ts";
import { parsePartition } from "./partitions.ts";

/** How long the change log keeps a bump, and so how old a cursor may be. */
export const CHANGE_LOG_MS = 24 * 60 * 60_000;
/** The most partitions a cursor names. */
const MOST_PARTITIONS = 1_000;
/**
 * The longest cursor read. The largest approved scope (500 repositories of
 * the longest names, 500 queues, 50 targets) seals to under 200,000
 * characters; a longer one is no cursor this release minted.
 */
const MOST_CURSOR = 400_000;
/** The most targets, or queues, a cursor names in one partition. */
const MOST_NAMED = 1_000;

/** Where a cursor stands in one partition's log: the log's id ("" before its first bump) and the last bump it covers. */
export interface Position {
  readonly log: string;
  readonly seq: number;
}

/** What a call subscribed to in one partition, as its cursor seals it. */
export interface Subscribed {
  /** The host's scope, every bump there. */
  readonly scope: boolean;
  /** In the directory under the scope: the host's queues then, each as its `queueKey`. */
  readonly queues: readonly string[];
  /** Each target subscribed to, by its `subscriptionKey`, with its kinds (null for every kind). */
  readonly targets: ReadonlyMap<string, readonly ChangeKind[] | null>;
}

/** One partition of a cursor: its position and what was subscribed to there. */
export interface CursorEntry {
  readonly position: Position;
  readonly subscribed: Subscribed;
}

/** How a cursor reads: none, malformed, expired, or its entries. */
export type OpenedCursor =
  | { readonly kind: "none" }
  | { readonly kind: "malformed" }
  | { readonly kind: "expired" }
  | {
      readonly kind: "open";
      readonly entries: ReadonlyMap<string, CursorEntry>;
    };

/** The identity's sealing, as the change feed uses it. */
export interface CursorSeal {
  sealCursor(value: unknown): Promise<string>;
  openCursor(cursor: string): Promise<unknown>;
}

const wholeFrom = (value: unknown, least: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= least;

const names = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length <= MOST_NAMED &&
  value.every((name) => typeof name === "string");

/**
 * A queue's name as a cursor seals it: 16 hexadecimal digits from two
 * 32-bit FNV-1a hashes, so the largest approved scope's cursor stays small.
 */
function queueKey(queue: string): string {
  let first = 0x811c9dc5;
  let second = 0xcbf29ce4;
  for (let index = 0; index < queue.length; index++) {
    const code = queue.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193);
    second = Math.imul(second ^ code, 0x01000193) ^ (second >>> 15);
  }
  const hex = (value: number) => (value >>> 0).toString(16).padStart(8, "0");
  return hex(first) + hex(second);
}

/** What `plan` subscribes to, as a cursor seals it. */
export function subscribedOf(plan: PartitionPlan): Subscribed {
  return {
    scope: plan.scope,
    queues: plan.scope ? (plan.queues ?? []).map(queueKey) : [],
    targets: new Map(
      [...plan.targets].map(([key, target]) => [key, target.kinds]),
    ),
  };
}

/** Whether two subscriptions in a partition are the same. */
export function sameSubscribed(left: Subscribed, right: Subscribed): boolean {
  const kinds = (value: readonly ChangeKind[] | null | undefined) =>
    value === null ? "*" : value === undefined ? "-" : encodeKinds(value);
  return (
    left.scope === right.scope &&
    left.queues.join(",") === right.queues.join(",") &&
    left.targets.size === right.targets.size &&
    [...left.targets].every(
      ([target, value]) => kinds(right.targets.get(target)) === kinds(value),
    )
  );
}

function targetsOf(
  value: unknown,
): Map<string, readonly ChangeKind[] | null> | null {
  const held = asObject(value);
  if (!held) return null;
  const entries = Object.entries(held);
  if (entries.length > MOST_NAMED) return null;
  const targets = new Map<string, readonly ChangeKind[] | null>();
  for (const [target, kinds] of entries) {
    if (typeof kinds !== "string") return null;
    targets.set(target, kinds === "*" ? null : decodeKinds(kinds));
  }
  return targets;
}

function entryOf(value: unknown): CursorEntry | null {
  if (!Array.isArray(value) || value.length !== 5) return null;
  const [log, seq, scope, queues, targets] = value as unknown[];
  const held = targetsOf(targets);
  if (
    typeof log !== "string" ||
    log.length > 64 ||
    !wholeFrom(seq, 0) ||
    (log === "" && seq > 0) ||
    (scope !== 0 && scope !== 1) ||
    !names(queues) ||
    !held
  )
    return null;
  return {
    position: { log, seq },
    subscribed: { scope: scope === 1, queues, targets: held },
  };
}

function entriesOf(value: unknown): ReadonlyMap<string, CursorEntry> | null {
  const held = asObject(value);
  if (!held) return null;
  const listed = Object.entries(held);
  if (listed.length > MOST_PARTITIONS) return null;
  const entries = new Map<string, CursorEntry>();
  for (const [partition, entry] of listed) {
    const parsed = entryOf(entry);
    if (!parsePartition(partition).ok || !parsed) return null;
    entries.set(partition, parsed);
  }
  return entries;
}

/**
 * Opens `cursor` for `host` at `now`. `malformed` when it is no cursor at
 * all: not the sealed shape. `expired`, which hands its caller a fresh
 * cursor, when another hub's key sealed it, another host holds it, it is
 * older than the change log keeps, it is longer than a cursor this release
 * mints, or this hub sealed it in a form this release does not read (a hub
 * is upgraded before its hosts, so a cursor of the release before must not
 * stop a subscriber).
 */
export async function openChangesCursor(
  seal: CursorSeal,
  cursor: string | null,
  host: string,
  now: number,
): Promise<OpenedCursor> {
  if (cursor === null) return { kind: "none" };
  if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/u.test(cursor))
    return { kind: "malformed" };
  if (cursor.length > MOST_CURSOR) return { kind: "expired" };
  const body = asObject(await seal.openCursor(cursor));
  const entries = entriesOf(body?.p);
  if (
    body?.v !== 2 ||
    body.h !== host ||
    !wholeFrom(body.t, 0) ||
    now - body.t > CHANGE_LOG_MS ||
    !entries
  )
    return { kind: "expired" };
  return { kind: "open", entries };
}

/** A cursor for `host` at `now` naming `entries`. */
export function sealChangesCursor(
  seal: CursorSeal,
  host: string,
  now: number,
  entries: ReadonlyMap<string, CursorEntry>,
): Promise<string> {
  const p = Object.fromEntries(
    [...entries].map(([partition, { position, subscribed }]) => [
      partition,
      [
        position.log,
        position.seq,
        subscribed.scope ? 1 : 0,
        subscribed.queues,
        Object.fromEntries(
          [...subscribed.targets].map(([target, kinds]) => [
            target,
            kinds === null ? "*" : encodeKinds(kinds),
          ]),
        ),
      ],
    ]),
  );
  return seal.sealCursor({ v: 2, h: host, t: now, p });
}

/** Whether `held` kinds cover every kind `wanted` names. */
function kindsCover(
  held: readonly ChangeKind[] | null,
  wanted: readonly ChangeKind[] | null,
): boolean {
  if (held === null) return true;
  return (wanted ?? CHANGE_KINDS).every((kind) => held.includes(kind));
}

/**
 * What `plan` adds to what its cursor subscribed to in the partition
 * (`held`); every subscription of the plan when the cursor named none.
 */
export function addedTo(plan: PartitionPlan, held: Subscribed | undefined) {
  const targets = [...plan.targets.values()];
  if (held === undefined)
    return {
      repository: plan.scope ? plan.repository : null,
      queues: plan.scope ? [...(plan.queues ?? [])] : [],
      targets,
    };
  const repositoryScope = plan.repository !== null;
  const covered = (queue: string | undefined) =>
    held.scope &&
    (repositoryScope || held.queues.includes(queueKey(queue ?? "")));
  return {
    repository:
      plan.scope && repositoryScope && !held.scope ? plan.repository : null,
    queues:
      plan.scope && !repositoryScope
        ? (plan.queues ?? []).filter((queue) => !covered(queue))
        : [],
    targets: targets.filter((target) => {
      const key = subscriptionKey(target.target, target.queue);
      return (
        !covered(target.queue) &&
        !(
          held.targets.has(key) &&
          kindsCover(held.targets.get(key) ?? null, target.kinds)
        )
      );
    }),
  };
}
