/** The queue reading a tick keeps between runs, validated before it serves again. */
import { isRecord, isString, isStringArray } from "../../../shared/guards.ts";
import type {
  PoolIssue,
  QueueParent,
  QueueRelation,
} from "../../../skills/do-item/scripts/lib/tracker/port.ts";

/** An assigned issue as the queue read holds it; `parent` is `undefined` when the read did not carry it. */
export interface HeldIssue {
  issue: PoolIssue;
  relations: QueueRelation[] | null;
  parent: QueueParent | null | undefined;
}

export interface Snapshot {
  version: 1;
  watermarks?: Readonly<Record<string, string>> | undefined;
  boundaryRows?: Readonly<Record<string, ReadonlyArray<string>>> | undefined;
  membershipAt?: number;
  /** Metadata invalidations that happened since the last full reading. */
  revisions?: Record<string, number>;
  shape?: string;
  /** When the queue was last read whole or in part (the tick's clock). */
  readAt: number;
  /** When the reading was last taken whole. */
  fullAt: number;
  /** The probe's watermark: changes after it count. */
  since: string;
  open: HeldIssue[];
  progress: PoolIssue[];
  pool: Record<string, PoolIssue | null>;
  itemFacts?: Record<string, Record<string, unknown>>;
}

function poolIssue(value: unknown): value is PoolIssue {
  return (
    isRecord(value) &&
    isString(value.identifier) &&
    isString(value.title) &&
    (value.url === null || isString(value.url)) &&
    typeof value.priority === "number" &&
    Number.isFinite(value.priority) &&
    (value.type === null || isString(value.type)) &&
    (value.size === null || isString(value.size)) &&
    isString(value.createdAt) &&
    isRecord(value.state) &&
    isString(value.state.id) &&
    isString(value.state.name) &&
    Array.isArray(value.labels) &&
    value.labels.every(isString) &&
    typeof value.isEpic === "boolean" &&
    typeof value.hasOpenChildren === "boolean" &&
    Array.isArray(value.truncated) &&
    value.truncated.every(isString)
  );
}

function queueRelation(value: unknown): boolean {
  return (
    isRecord(value) &&
    isString(value.issue) &&
    (value.state === null || isString(value.state))
  );
}

function queueParent(value: unknown): value is QueueParent {
  return (
    isRecord(value) &&
    poolIssue(value.issue) &&
    isString(value.description) &&
    (value.parent === null || isString(value.parent))
  );
}

function heldIssue(value: unknown): value is HeldIssue {
  if (!isRecord(value) || !poolIssue(value.issue)) return false;
  const { relations, parent } = value;
  if (
    relations !== null &&
    relations !== undefined &&
    (!Array.isArray(relations) || !relations.every(queueRelation))
  )
    return false;
  if (parent !== null && parent !== undefined && !queueParent(parent))
    return false;
  return true;
}

const optional = (value: unknown, valid: (value: unknown) => boolean) =>
  value === undefined || valid(value);

const stringMap = (value: unknown): boolean =>
  isRecord(value) && Object.values(value).every(isString);

const rowsMap = (value: unknown): boolean =>
  isRecord(value) && Object.values(value).every(isStringArray);

const numberMap = (value: unknown): boolean =>
  isRecord(value) &&
  Object.values(value).every(
    (entry) => typeof entry === "number" && Number.isFinite(entry),
  );

const factsMap = (value: unknown): boolean =>
  isRecord(value) && Object.values(value).every(isRecord);

function poolEntry(value: unknown): boolean {
  return value === null || poolIssue(value);
}

/** The saved reading, or `null` for one that does not hold the shape the queue reads. */
export function snapshotOf(value: unknown): Snapshot | null {
  if (!isRecord(value)) return null;
  const s = value;
  return s.version === 1 &&
    typeof s.readAt === "number" &&
    Number.isFinite(s.readAt) &&
    typeof s.fullAt === "number" &&
    Number.isFinite(s.fullAt) &&
    isString(s.since) &&
    Array.isArray(s.open) &&
    s.open.every(heldIssue) &&
    Array.isArray(s.progress) &&
    s.progress.every(poolIssue) &&
    isRecord(s.pool) &&
    Object.values(s.pool).every(poolEntry) &&
    optional(s.watermarks, stringMap) &&
    optional(s.boundaryRows, rowsMap) &&
    optional(
      s.membershipAt,
      (entry) => typeof entry === "number" && Number.isFinite(entry),
    ) &&
    optional(s.revisions, numberMap) &&
    optional(s.shape, isString) &&
    optional(s.itemFacts, factsMap)
    ? (s as unknown as Snapshot)
    : null;
}

/** The keys a reading depended on: what the probe watches. */
export function watched(s: Snapshot): string[] {
  const keys = new Set<string>([
    ...Object.keys(s.pool),
    ...Object.keys(s.itemFacts ?? {}),
  ]);
  for (const h of s.open) {
    keys.add(h.issue.identifier);
    for (const r of h.relations ?? []) keys.add(r.issue);
    if (h.parent) keys.add(h.parent.issue.identifier);
  }
  for (const p of s.progress) keys.add(p.identifier);
  return [...keys];
}
