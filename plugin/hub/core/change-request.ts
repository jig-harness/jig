/**
 * What a `changes` call asks
 * ([design/control-plane.md § The change feed](../../../design/control-plane.md#the-change-feed)).
 *
 * A call subscribes to the host's scope (`scope: true`: every repository
 * and queue its approved scope covers), to targets (`targets`: a pull
 * request or a tracker issue, past a version, in some kinds), or both.
 * Each subscription reads one partition's change log: a repository's, or
 * the directory's for tracker issues. The cursor it carries is
 * `change-cursor.ts`'s.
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
/** The most targets one call subscribes to. */
const MOST_TARGETS = 50;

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

/**
 * The key one subscription is planned and sealed under: a pull request's
 * target, or a tracker issue's with the queue it was asked for.
 */
export function subscriptionKey(
  target: string,
  queue: string | null | undefined,
): string {
  return queue ? `${target}@${queue}` : target;
}

/** One version and the kinds wanted past it, as one subscription asked. */
export interface Wanted {
  readonly after: number;
  readonly kinds: readonly ChangeKind[] | null;
}

/**
 * What a call asks of one target (and, for a tracker issue, one queue):
 * each subscription's own version and kinds, and all their kinds together.
 */
export interface PlannedTarget extends Omit<TargetSubscription, "after"> {
  readonly wants: readonly Wanted[];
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
  /** The target subscriptions in it, each under its `subscriptionKey`. */
  readonly targets: ReadonlyMap<string, PlannedTarget>;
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

/** What a target subscription names beside its target: its `after` and its kinds. */
type Since = Pick<TargetSubscription, "after" | "kinds">;

/** A pull request or a GitHub issue of a repository, subscribed since `since`. */
function repositoryTarget(
  input: Record<string, unknown>,
  kind: "pull" | "issue",
  since: Since,
): TargetSubscription | null {
  const { repository } = input;
  const number = input[kind];
  if (typeof repository !== "string" || !wholeFrom(number, 1)) return null;
  const name = repository.toLowerCase();
  const partition = repositoryPartition(name);
  if (!parsePartition(partition).ok) return null;
  return {
    partition,
    target: `${kind}:${number}`,
    ...since,
    named: { kind, repository: name, [kind]: number },
  };
}

/** A Linear issue under the queue the subscription names, subscribed since `since`. */
function linearTarget(
  input: Record<string, unknown>,
  since: Since,
): TargetSubscription | null {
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
    ...since,
    named: { kind: "linear", queue: queue.toUpperCase(), id },
    queue: queue.toUpperCase(),
  };
}

function readTarget(value: unknown): TargetSubscription | null {
  const input = asObject(value);
  if (!input) return null;
  const after = input.after ?? 0;
  const kinds = readKinds(input.kinds);
  if (!wholeFrom(after, 0) || kinds === false) return null;
  const since = { after, kinds };
  if (input.kind === "pull" || input.kind === "issue")
    return repositoryTarget(input, input.kind, since);
  return input.kind === "linear" ? linearTarget(input, since) : null;
}

const absentOr = (value: unknown, test: (value: unknown) => boolean) =>
  value === undefined || test(value);

/** A cursor as a call may carry it: none, or a string the cursor's own reader judges. */
const cursorShape = (value: unknown) =>
  value === null || (typeof value === "string" && value.length > 0);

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
  [...new Set(queues.map((queue) => queue.toUpperCase()))].sort((left, right) =>
    left.localeCompare(right),
  );

/** Whether the host's approved scope covers `target`. */
export function inScope(target: TargetSubscription, auth: Authorized): boolean {
  return scopeCovers(auth.scope, target.partition, target.queue);
}

/** `existing`, if any, with one more subscription to its target. */
function planned(
  existing: PlannedTarget | undefined,
  { after, ...target }: TargetSubscription,
): PlannedTarget {
  const wants = [...(existing?.wants ?? []), { after, kinds: target.kinds }];
  const kinds = wants.some((want) => want.kinds === null)
    ? null
    : CHANGE_KINDS.filter((kind) =>
        wants.some((want) => want.kinds?.includes(kind)),
      );
  return { ...target, kinds, wants };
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
      targets: Map<string, PlannedTarget>;
    }
  >();
  const plan = (partition: string, repository: string | null) => {
    const held = plans.get(partition) ?? {
      repository,
      scope: false,
      targets: new Map<string, PlannedTarget>(),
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
    const key = subscriptionKey(target.target, target.queue);
    held.targets.set(key, planned(held.targets.get(key), target));
  }
  return [...plans.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([partition, held]) => ({
      partition,
      ...held,
      queues: partition === DIRECTORY_PARTITION ? queues : null,
    }));
}
