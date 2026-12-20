/** The queue reading a tick keeps between runs, validated before it serves again. */
import { swallow } from "../../../shared/errors.ts";
import { isRecord, isString, isStringArray } from "../../../shared/guards.ts";
import { RELATION_TYPES } from "../../../skills/do-item/scripts/lib/tracker/relation-port.ts";
import type { DispatchRawIssue } from "../../../skills/do-item/scripts/lib/tracker/dispatch-source.ts";
import {
  parseIssue,
  stateInputOf,
} from "../../../skills/do-item/scripts/lib/tracker/jira/read.ts";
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
  /** Answers their own reader judges for freshness, so a changed item or a full reading keeps them. */
  judgedFacts?: Record<string, JudgedFact>;
}

/** One judged answer: the item it is about, when it was read, and the issues whose changes the probe watches. */
export interface JudgedFact {
  item: string;
  at: number;
  value: unknown;
  watch: string[];
}

function poolIssue(
  value: unknown,
  adapter?: string,
  native = false,
): value is PoolIssue {
  return (
    isRecord(value) &&
    validIssueCore(value) &&
    validIssueOptions(value) &&
    (native
      ? value.nativeRow !== undefined && nativeRow(value.nativeRow, adapter)
      : value.nativeRow === undefined || nativeRow(value.nativeRow, adapter))
  );
}

function validIssueCore(value: Record<string, unknown>): boolean {
  return validIssueBasics(value) && validIssueQueueFields(value);
}

function validIssueBasics(value: Record<string, unknown>): boolean {
  return (
    isString(value.identifier) &&
    isString(value.title) &&
    (value.url === null || isString(value.url)) &&
    validIssueFacets(value) &&
    isString(value.createdAt)
  );
}

function validIssueFacets(value: Record<string, unknown>): boolean {
  return (
    typeof value.priority === "number" &&
    Number.isFinite(value.priority) &&
    (value.type === null || isString(value.type)) &&
    (value.size === null || isString(value.size))
  );
}

function validIssueQueueFields(value: Record<string, unknown>): boolean {
  return (
    validIssueState(value.state) &&
    validAssignee(value.assignee) &&
    Array.isArray(value.labels) &&
    value.labels.every(isString) &&
    typeof value.isEpic === "boolean" &&
    typeof value.hasOpenChildren === "boolean" &&
    Array.isArray(value.truncated) &&
    value.truncated.every(isString)
  );
}

function validIssueState(value: unknown): boolean {
  return (
    isRecord(value) &&
    isString(value.id) &&
    isString(value.name) &&
    isString(value.type)
  );
}

function validAssignee(value: unknown): boolean {
  return (
    value === null ||
    (isRecord(value) && isString(value.id) && isString(value.name))
  );
}

function validIssueOptions(value: Record<string, unknown>): boolean {
  return (
    optional(value.nativeType, (entry) => entry === null || isString(entry)) &&
    optional(value.hiddenLabels, isStringArray) &&
    optional(value.readWarnings, isStringArray) &&
    optional(value.unmappedFacets, facets) &&
    optional(value.unavailableFacets, facets) &&
    optional(value.updatedAt, isString) &&
    optional(value.terminalAt, (entry) => entry === null || isString(entry)) &&
    optional(
      value.assigneeCount,
      (entry) =>
        typeof entry === "number" && Number.isInteger(entry) && entry >= 0,
    ) &&
    optional(value.hasChildren, (entry) => typeof entry === "boolean")
  );
}

/** Native carriers retain their adapter-owned payload for later projection. */
function nativeRow(
  value: unknown,
  adapter?: string,
): value is DispatchRawIssue {
  return (
    nativeRowCore(value, adapter) &&
    nativeRowRelations(value) &&
    nativeRowParent(value, adapter)
  );
}

function nativeRowCore(
  value: unknown,
  adapter?: string,
): value is Record<string, unknown> {
  return (
    isRecord(value) &&
    isString(value.identifier) &&
    isRecord(value.value) &&
    validNativePayload(value.value, adapter)
  );
}

/**
 * Most adapters retain their raw issue object, which belongs to the adapter to
 * validate at projection time. Jira alone wraps that object in a carrier with
 * children, so reject an incomplete carrier before an offline read can serve
 * it. This deliberately does not impose Jira's wrapper on other adapters.
 */
function validNativePayload(
  value: Record<string, unknown>,
  adapter?: string,
): boolean {
  if (adapter !== undefined && adapter !== "jira") return true;
  const jiraCarrier =
    adapter === "jira" || "issue" in value || "children" in value;
  if (!jiraCarrier) return true;
  return (
    jiraDispatchIssue(value.issue) &&
    Array.isArray(value.children) &&
    value.children.every(jiraDispatchChild)
  );
}

function jiraDispatchIssue(value: unknown): boolean {
  return (
    jiraIssueCore(value) &&
    isString(value.fields.summary) &&
    parses(() => parseIssue(value, ""))
  );
}

/** Child search requests only its parent, state, type and resolution fields. */
function jiraDispatchChild(value: unknown): boolean {
  return (
    jiraIssueCore(value) &&
    isRecord(value.fields.parent) &&
    isString(value.fields.parent.key) &&
    parses(() => stateInputOf(value))
  );
}

function parses(read: () => unknown): boolean {
  try {
    read();
    return true;
  } catch (error) {
    swallow(error, "validate a saved Jira carrier");
    return false;
  }
}

function jiraIssueCore(
  value: unknown,
): value is Record<string, unknown> & { fields: Record<string, unknown> } {
  return (
    isRecord(value) &&
    isString(value.key) &&
    isRecord(value.fields) &&
    jiraStatus(value.fields.status) &&
    isRecord(value.fields.issuetype) &&
    isString(value.fields.issuetype.name)
  );
}

function jiraStatus(value: unknown): boolean {
  return (
    isRecord(value) &&
    isString(value.name) &&
    isRecord(value.statusCategory) &&
    isString(value.statusCategory.key) &&
    ["new", "indeterminate", "done"].includes(value.statusCategory.key)
  );
}

function nativeRowRelations(value: Record<string, unknown>): boolean {
  const { relations } = value;
  return (
    relations === undefined ||
    relations === null ||
    (Array.isArray(relations) && relations.every(queueRelation))
  );
}

function nativeRowParent(
  value: Record<string, unknown>,
  adapter?: string,
): boolean {
  const { parent } = value;
  return (
    parent === undefined ||
    parent === null ||
    (isRecord(parent) &&
      nativeRow(parent.issue, adapter) &&
      isString(parent.description) &&
      (parent.parent === null || isString(parent.parent)))
  );
}

function queueRelation(value: unknown): boolean {
  if (!isRecord(value) || !isString(value.issue)) return false;
  return (
    ([...RELATION_TYPES, "blocked_by", "duplicated_by"] as string[]).includes(
      value.type as string,
    ) &&
    (value.state === null || isString(value.state))
  );
}

function queueParent(
  value: unknown,
  adapter?: string,
  native = false,
): value is QueueParent {
  return (
    isRecord(value) &&
    poolIssue(value.issue, adapter, native) &&
    isString(value.description) &&
    (value.parent === null || isString(value.parent))
  );
}

function heldIssue(
  value: unknown,
  adapter?: string,
  native = false,
): value is HeldIssue {
  return (
    isRecord(value) &&
    poolIssue(value.issue, adapter, native) &&
    validHeldRelations(value.relations) &&
    validHeldParent(value.parent, adapter, native)
  );
}

function validHeldRelations(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    (Array.isArray(value) && value.every(queueRelation))
  );
}

function validHeldParent(
  value: unknown,
  adapter?: string,
  native = false,
): boolean {
  return (
    value === null || value === undefined || queueParent(value, adapter, native)
  );
}

const optional = (value: unknown, valid: (value: unknown) => boolean) =>
  value === undefined || valid(value);

const facets = (value: unknown): boolean =>
  Array.isArray(value) &&
  value.every(
    (entry) => entry === "type" || entry === "priority" || entry === "size",
  );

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

function poolEntry(value: unknown, adapter?: string, native = false): boolean {
  return value === null || poolIssue(value, adapter, native);
}

const judgedMap = (value: unknown): boolean =>
  isRecord(value) &&
  Object.values(value).every(
    (entry) =>
      isRecord(entry) &&
      isString(entry.item) &&
      typeof entry.at === "number" &&
      Number.isFinite(entry.at) &&
      isStringArray(entry.watch),
  );

/** The kept per-item answers, with the ones their own reader judges. */
const savedFacts = (s: Record<string, unknown>): boolean =>
  optional(s.itemFacts, factsMap) && optional(s.judgedFacts, judgedMap);

/** The saved reading, or `null` for one that does not hold the shape the queue reads. */
export function snapshotOf(value: unknown, adapter?: string): Snapshot | null {
  if (!isRecord(value)) return null;
  const s = value;
  // A native view saves its snapshot with its shape; every row it serves is
  // projected through its carrier, while an ordinary projected snapshot has none.
  const native = s.shape !== undefined;
  return s.version === 1 &&
    typeof s.readAt === "number" &&
    Number.isFinite(s.readAt) &&
    typeof s.fullAt === "number" &&
    Number.isFinite(s.fullAt) &&
    isString(s.since) &&
    Array.isArray(s.open) &&
    s.open.every((held) => heldIssue(held, adapter, native)) &&
    Array.isArray(s.progress) &&
    s.progress.every((issue) => poolIssue(issue, adapter, native)) &&
    isRecord(s.pool) &&
    Object.values(s.pool).every((entry) => poolEntry(entry, adapter, native)) &&
    optional(s.watermarks, stringMap) &&
    optional(s.boundaryRows, rowsMap) &&
    optional(
      s.membershipAt,
      (entry) => typeof entry === "number" && Number.isFinite(entry),
    ) &&
    optional(s.revisions, numberMap) &&
    optional(s.shape, isString) &&
    savedFacts(s)
    ? (s as unknown as Snapshot)
    : null;
}

/** The keys a reading depended on: what the probe watches. */
export function watched(s: Snapshot): string[] {
  const keys = new Set<string>([
    ...Object.keys(s.pool),
    ...Object.keys(s.itemFacts ?? {}),
    ...Object.values(s.judgedFacts ?? {}).flatMap(({ item, watch }) => [
      item,
      ...watch,
    ]),
  ]);
  for (const h of s.open) {
    keys.add(h.issue.identifier);
    for (const r of h.relations ?? []) keys.add(r.issue);
    if (h.parent) keys.add(h.parent.issue.identifier);
  }
  for (const p of s.progress) keys.add(p.identifier);
  return [...keys];
}
