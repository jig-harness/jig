/**
 * What a `changes` call asks, and the cursor it carries
 * ([design/control-plane.md § The change feed](../../../design/control-plane.md#the-change-feed)).
 *
 * A call subscribes to the host's scope (`scope: true`: every repository
 * and queue its approved scope covers), to targets (`targets`: a pull
 * request or a tracker issue, past a version, in some kinds), or both.
 * Each subscription reads one partition's change log: a repository's, or
 * the directory's for tracker issues. The cursor names a position in each
 * partition it covers, sealed under the hub's identity key so that a
 * cursor another hub minted does not open here.
 */
import { CHANGE_KINDS, type ChangeKind, isChangeKind } from "./change-kinds.ts";
import type { Authorized } from "./host-operations.ts";
import { asObject, scopeCovers } from "./host-wire.ts";
import {
  DIRECTORY_PARTITION,
  parsePartition,
  repositoryPartition,
} from "./partitions.ts";
import { linearIssueId } from "./world-facts.ts";
import { issueTarget } from "./world-operations.ts";

/** The longest hold a call may ask: under the proxies' and tunnels' usual 60 seconds. */
export const MAX_HOLD_MS = 55_000;
/** How long a `changes` call may run, its hold included. */
export const CHANGES_DEADLINE_MS = 60_000;
/** How long the change log keeps a bump, and so how old a cursor may be. */
export const CHANGE_LOG_MS = 24 * 60 * 60_000;
/** The most targets one call subscribes to. */
const MOST_TARGETS = 50;
/** The most partitions a cursor names. */
const MOST_PARTITIONS = 1_000;
/** The longest cursor a call may carry. */
const MOST_CURSOR = 200_000;

/** One target subscription, as the call names it and as the change log keys it. */
export interface TargetSubscription {
  readonly partition: string;
  readonly target: string;
  /** Only bumps after this version. */
  readonly after: number;
  /** Only bumps that moved one of these; null for every kind. */
  readonly kinds: readonly ChangeKind[] | null;
  /** The target as the call named it, for the answer. */
  readonly named: Readonly<Record<string, string | number>>;
  /** A tracker issue's queue, as the call named it. */
  readonly queue?: string;
}

/** A parsed `changes` call. */
export interface ChangesRequest {
  /** The cursor it carries; null on a first call. */
  readonly cursor: string | null;
  readonly scope: boolean;
  readonly targets: readonly TargetSubscription[];
  readonly holdMs: number;
}

/** One partition a call reads, and what it reads there. */
export interface PartitionPlan {
  readonly partition: string;
  /** The repository, for a repository's partition. */
  readonly repository: string | null;
  /** The host's scope covers it: every bump there is the host's. */
  readonly scope: boolean;
  /** In the directory: the host's queues, the only teams whose bumps it sees. */
  readonly queues: readonly string[] | null;
  /** The target subscriptions in it, by target. */
  readonly targets: ReadonlyMap<string, TargetSubscription>;
}

/** Where a cursor stands in one partition: its log's start and the last bump it covers. */
export interface Position {
  readonly epoch: number;
  readonly seq: number;
}

const wholeFrom = (value: unknown, least: number): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= least;

function readKinds(value: unknown): readonly ChangeKind[] | null | false {
  if (value === undefined) return null;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > CHANGE_KINDS.length ||
    !value.every(isChangeKind)
  )
    return false;
  return CHANGE_KINDS.filter((kind) => value.includes(kind));
}

function readTarget(value: unknown): TargetSubscription | null {
  const input = asObject(value);
  if (!input) return null;
  const after = input.after ?? 0;
  const kinds = readKinds(input.kinds);
  if (!wholeFrom(after, 0) || kinds === false) return null;
  if (input.kind === "pull") {
    const { repository, pull } = input;
    if (typeof repository !== "string" || !wholeFrom(pull, 1)) return null;
    const name = repository.toLowerCase();
    const partition = repositoryPartition(name);
    if (!parsePartition(partition).ok) return null;
    return {
      partition,
      target: `pull:${pull}`,
      after,
      kinds,
      named: { kind: "pull", repository: name, pull },
    };
  }
  if (input.kind !== "linear") return null;
  const { queue } = input;
  const id = linearIssueId(input.id);
  if (
    typeof queue !== "string" ||
    !/^[a-zA-Z0-9_-]{1,128}$/u.test(queue) ||
    id === null
  )
    return null;
  return {
    partition: DIRECTORY_PARTITION,
    target: issueTarget(id),
    after,
    kinds,
    named: { kind: "linear", queue: queue.toUpperCase(), id },
    queue: queue.toUpperCase(),
  };
}

const absentOr = (value: unknown, test: (value: unknown) => boolean) =>
  value === undefined || test(value);

/** A cursor as a call may carry it: none, or a bounded string. */
const cursorShape = (value: unknown) =>
  value === null ||
  (typeof value === "string" &&
    value.length > 0 &&
    value.length <= MOST_CURSOR);

/** The call's target subscriptions, or null when one is malformed. */
function readTargets(value: unknown): TargetSubscription[] | null {
  if (!absentOr(value, Array.isArray)) return null;
  const listed = (value ?? []) as unknown[];
  if (listed.length > MOST_TARGETS) return null;
  const parsed: TargetSubscription[] = [];
  for (const one of listed) {
    const target = readTarget(one);
    if (!target) return null;
    parsed.push(target);
  }
  return parsed;
}

/** The call's subscriptions and hold, or null when it is malformed. */
export function readChangesRequest(
  body: Record<string, unknown>,
  maxHoldMs: number,
): ChangesRequest | null {
  const { cursor, scope, holdMs } = body;
  const hold = holdMs ?? maxHoldMs;
  const targets = readTargets(body.targets);
  const shaped =
    absentOr(cursor, cursorShape) &&
    absentOr(scope, (value) => typeof value === "boolean") &&
    wholeFrom(hold, 0) &&
    hold <= maxHoldMs;
  if (!shaped || targets === null || (scope !== true && targets.length === 0))
    return null;
  return {
    cursor: typeof cursor === "string" ? cursor : null,
    scope: scope === true,
    targets,
    holdMs: hold,
  };
}

const upper = (queues: readonly string[]) =>
  [...new Set(queues.map((queue) => queue.toUpperCase()))].sort();

/** Whether the host's approved scope covers `target`. */
export function inScope(target: TargetSubscription, auth: Authorized): boolean {
  return scopeCovers(auth.scope, target.partition, target.queue);
}

/** The partitions a call reads, in name order. */
export function planPartitions(
  request: ChangesRequest,
  auth: Authorized,
): PartitionPlan[] {
  const plans = new Map<
    string,
    {
      repository: string | null;
      scope: boolean;
      targets: Map<string, TargetSubscription>;
    }
  >();
  const plan = (partition: string, repository: string | null) => {
    const held = plans.get(partition) ?? {
      repository,
      scope: false,
      targets: new Map<string, TargetSubscription>(),
    };
    plans.set(partition, held);
    return held;
  };
  const queues = upper(auth.scope.queues);
  if (request.scope) {
    for (const repository of auth.scope.repositories)
      plan(repositoryPartition(repository), repository).scope = true;
    if (queues.length > 0) plan(DIRECTORY_PARTITION, null).scope = true;
  }
  for (const target of request.targets) {
    const parsed = parsePartition(target.partition);
    const held = plan(
      target.partition,
      parsed.ok && parsed.value.kind === "repository"
        ? parsed.value.repository
        : null,
    );
    const existing = held.targets.get(target.target);
    // Two subscriptions to one target: the wider of the two.
    held.targets.set(
      target.target,
      existing === undefined
        ? target
        : {
            ...target,
            after: Math.min(existing.after, target.after),
            kinds:
              existing.kinds === null || target.kinds === null
                ? null
                : CHANGE_KINDS.filter(
                    (kind) =>
                      existing.kinds?.includes(kind) ||
                      target.kinds?.includes(kind),
                  ),
          },
    );
  }
  return [...plans.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([partition, held]) => ({
      partition,
      ...held,
      queues: partition === DIRECTORY_PARTITION ? queues : null,
    }));
}

/** What a cursor seals: its host, when it was minted and its positions. */
interface CursorBody {
  readonly v: 1;
  readonly h: string;
  readonly t: number;
  readonly p: Readonly<Record<string, readonly [number, number]>>;
}

/** How a cursor reads: none, malformed, expired, or its positions. */
export type OpenedCursor =
  | { readonly kind: "none" }
  | { readonly kind: "malformed" }
  | { readonly kind: "expired" }
  | {
      readonly kind: "open";
      readonly positions: ReadonlyMap<string, Position>;
    };

/** The identity's sealing, as the change feed uses it. */
export interface CursorSeal {
  sealCursor(value: unknown): Promise<string>;
  openCursor(cursor: string): Promise<unknown>;
}

function positionsOf(value: unknown): ReadonlyMap<string, Position> | null {
  const held = asObject(value);
  if (!held) return null;
  const entries = Object.entries(held);
  if (entries.length > MOST_PARTITIONS) return null;
  const positions = new Map<string, Position>();
  for (const [partition, position] of entries) {
    if (
      !parsePartition(partition).ok ||
      !Array.isArray(position) ||
      position.length !== 2
    )
      return null;
    const [epoch, seq] = position as unknown[];
    if (!wholeFrom(epoch, 0) || !wholeFrom(seq, 0) || (epoch === 0 && seq > 0))
      return null;
    positions.set(partition, { epoch, seq });
  }
  return positions;
}

/**
 * Opens `cursor` for `host` at `now`: `expired` when another hub's key
 * sealed it, another host holds it, or it is older than the change log
 * keeps; `malformed` when it is no cursor at all.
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
  const body = asObject(await seal.openCursor(cursor));
  if (!body) return { kind: "expired" };
  const positions = positionsOf(body.p);
  if (
    body.v !== 1 ||
    typeof body.h !== "string" ||
    !wholeFrom(body.t, 0) ||
    !positions
  )
    return { kind: "malformed" };
  if (body.h !== host || now - body.t > CHANGE_LOG_MS)
    return { kind: "expired" };
  return { kind: "open", positions };
}

/** A cursor for `host` at `now` naming `positions`. */
export function sealChangesCursor(
  seal: CursorSeal,
  host: string,
  now: number,
  positions: ReadonlyMap<string, Position>,
): Promise<string> {
  const body: CursorBody = {
    v: 1,
    h: host,
    t: now,
    p: Object.fromEntries(
      [...positions].map(([partition, { epoch, seq }]) => [
        partition,
        [epoch, seq] as const,
      ]),
    ),
  };
  return seal.sealCursor(body);
}
