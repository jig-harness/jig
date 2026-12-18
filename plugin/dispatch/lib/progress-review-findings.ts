/**
 * The progress review's findings: the closed kinds, the facts each must
 * carry, a stable fingerprint, and the findings computed without an agent
 * ([design](../../../design/priorities-and-overview.md#progress-review-proposals-after-mechanical-facts)).
 *
 * A finding that something did not happen (no movement past the threshold)
 * is made only from complete data: the tracker and launch readings whole.
 * A planned wait (an item a start guard, hold or blocker keeps) is shown as
 * waiting, never as stalled. The epics-in-flight finding is a measure and
 * a recommendation, never a limit.
 */
import { byCodeUnit } from "../../shared/code-unit-order.ts";
import { isRecord } from "../../shared/guards.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { hashOf } from "../../shared/priorities/hash.ts";
import { isoFromMs } from "../../shared/time.ts";
import type { ReviewPolicy } from "./progress-review-config.ts";
import {
  type DigestItem,
  type ReviewDigest,
  sourcesComplete,
} from "./progress-review-digest.ts";

export const FINDING_KINDS = [
  "progress",
  "urgent",
  "repeated-hold",
  "idle-capacity",
  "scope-growth",
  "decision-owed",
  "epics-in-flight",
] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];

/** The kinds the review computes itself; a pass proposes only the others. */
export const MECHANICAL_KINDS: readonly FindingKind[] = [
  "progress",
  "urgent",
  "epics-in-flight",
];

export interface Finding {
  kind: FindingKind;
  /** What the finding is about: the repository, an epic or an objective. */
  scope: string;
  /** The references it names, sorted. */
  targets: string[];
  facts: Record<string, unknown>;
  /** References, never contents: `item:<key>`, `need:<target>`, `log:<seq>`. */
  evidence: string[];
  /** The review's input hash the finding was made from. */
  inputRevision: string;
  /** The no-movement threshold the host's review policy held. */
  noMovementMs: number;
}

type Check = (v: unknown) => boolean;
const str: Check = (v) => typeof v === "string" && v !== "";
const strOrNull: Check = (v) => v === null || str(v);
const num: Check = (v) => typeof v === "number" && Number.isFinite(v);
const numOrNull: Check = (v) => v === null || num(v);
const strs: Check = (v) => Array.isArray(v) && v.every(str);
const strsOrNull: Check = (v) => v === null || strs(v);
const map: Check = (v) => isRecord(v);
const bool: Check = (v) => typeof v === "boolean";
const list: Check = (v) => Array.isArray(v);

/** The facts each kind must carry, by name and shape. */
const FACTS: Record<FindingKind, Record<string, Check>> = {
  progress: {
    objective: strOrNull,
    epic: str,
    planned: strsOrNull,
    current: strs,
    stages: map,
    completed: strsOrNull,
    canceled: strsOrNull,
    noMovement: map,
    stalled: bool,
  },
  urgent: { issues: list, stalled: str, lastMovement: str },
  "repeated-hold": {
    holdClass: str,
    occurrences: (v) => num(v) && (v as number) >= 2,
    interval: map,
    remedy: str,
    issue: strOrNull,
    draft: strOrNull,
  },
  "idle-capacity": { free: num, ready: strs, weights: map, exclusions: list },
  "scope-growth": {
    planRevision: numOrNull,
    added: strs,
    outsideObjectives: strs,
  },
  "decision-owed": {
    decision: str,
    ownerRole: str,
    ageMs: num,
    blocked: strs,
    options: strs,
  },
  "epics-in-flight": {
    inProgress: strs,
    closed28: strs,
    threshold: num,
    readAt: str,
  },
};

/** Check one finding against the closed schema; the finding, or why it is refused. */
export function checkFinding(value: unknown): Outcome<Finding, "invalid"> {
  if (!isRecord(value)) return failed("invalid", "a finding is an object");
  const head = headProblem(value);
  if (head !== null) return failed("invalid", head);
  const kind = value.kind as FindingKind;
  const facts = value.facts as Record<string, unknown>;
  const problem = factsProblem(kind, facts);
  if (problem !== null) return failed("invalid", problem);
  return ok({
    kind,
    scope: value.scope as string,
    targets: [...(value.targets as string[])].sort(byCodeUnit),
    facts,
    evidence: value.evidence as string[],
    inputRevision: value.inputRevision as string,
    noMovementMs: value.noMovementMs as number,
  });
}

/** What every finding carries beside its facts, each with the reason it is refused. */
const HEAD: Array<[string, Check, string]> = [
  [
    "kind",
    (v) => (FINDING_KINDS as readonly unknown[]).includes(v),
    `kind must be one of ${FINDING_KINDS.join(", ")}`,
  ],
  ["scope", str, "scope must be a nonempty string"],
  ["targets", strs, "targets must list references"],
  ["evidence", strs, "evidence must list references"],
  ["inputRevision", str, "inputRevision must name the review's input hash"],
  ["noMovementMs", num, "noMovementMs must record the no-movement threshold"],
  ["facts", map, "facts must be an object"],
];

function headProblem(value: Record<string, unknown>): string | null {
  return HEAD.find(([name, check]) => !check(value[name]))?.[2] ?? null;
}

function factsProblem(
  kind: FindingKind,
  facts: Record<string, unknown>,
): string | null {
  const shape = FACTS[kind];
  const missing = Object.entries(shape).find(
    ([name, check]) => !(name in facts) || !check(facts[name]),
  );
  if (missing !== undefined)
    return `a ${kind} finding must carry ${missing[0]}`;
  const extra = Object.keys(facts).filter((k) => !(k in shape));
  if (extra.length > 0)
    return `a ${kind} finding has unknown facts: ${extra.join(", ")}`;
  if (kind === "repeated-hold" && facts.issue === null && facts.draft === null)
    return "a repeated-hold finding links an existing issue or a file draft";
  return null;
}

/** A finding's stable identity: its kind, scope and targets. */
export function fingerprint(
  finding: Pick<Finding, "kind" | "scope" | "targets">,
): string {
  return hashOf({
    kind: finding.kind,
    scope: finding.scope,
    targets: [...finding.targets].sort(byCodeUnit),
  });
}

/** The epics-in-flight threshold: `max(floor, factor x closed in 28 days)`. */
export function epicsThreshold(closed28: number, policy: ReviewPolicy): number {
  return Math.max(policy.epicsFloor, policy.epicsFactor * closed28);
}

/** The findings the review computes from the digest, without an agent. */
export function mechanicalFindings(
  digest: ReviewDigest,
  revision: string,
  nowMs: number,
): Finding[] {
  const base = {
    inputRevision: revision,
    noMovementMs: digest.policy.noMovementMs,
  };
  // "No movement" is a finding that something did not happen: only complete
  // tracker and launch readings support it.
  const whole = sourcesComplete(digest, ["tracker", "launches"]);
  return [
    ...urgentFindings(digest, whole, nowMs, base),
    ...progressFindings(digest, whole, nowMs, base),
    ...epicsFindings(digest, base),
  ];
}

type Base = Pick<Finding, "inputRevision" | "noMovementMs">;

/** Whether `item` could move now and did not for the threshold. */
function stalled(
  item: DigestItem,
  whole: boolean,
  nowMs: number,
  thresholdMs: number,
): boolean {
  return (
    whole && item.waiting === null && nowMs - item.movableMs >= thresholdMs
  );
}

function urgentFindings(
  digest: ReviewDigest,
  whole: boolean,
  nowMs: number,
  base: Base,
): Finding[] {
  const urgent = digest.items.filter((i) => i.priority === 1);
  return urgent
    .filter((i) => stalled(i, whole, nowMs, base.noMovementMs))
    .map((i) => ({
      ...base,
      kind: "urgent",
      scope: digest.repo,
      targets: [i.key],
      facts: {
        issues: digest.urgent.issues,
        stalled: i.key,
        lastMovement: isoFromMs(i.movedMs),
      },
      evidence: [`item:${i.key}`],
    }));
}

/** One `progress` measure per epic the snapshot's items name as their parent. */
function progressFindings(
  digest: ReviewDigest,
  whole: boolean,
  nowMs: number,
  base: Base,
): Finding[] {
  const byEpic = new Map<string, DigestItem[]>();
  for (const i of digest.items)
    if (i.parent !== null && i.stage !== "ancestor")
      byEpic.set(i.parent, [...(byEpic.get(i.parent) ?? []), i]);
  return [...byEpic.entries()]
    .sort(([a], [b]) => byCodeUnit(a, b))
    .map(([epic, children]) =>
      epicProgress(digest, epic, children, { whole, nowMs, base }),
    );
}

/** One epic's `progress` measure from the children the snapshot holds. */
function epicProgress(
  digest: ReviewDigest,
  epic: string,
  children: DigestItem[],
  at: { whole: boolean; nowMs: number; base: Base },
): Finding {
  const { whole, nowMs, base } = at;
  const stages: Record<string, number> = {};
  for (const c of children) stages[c.stage] = (stages[c.stage] ?? 0) + 1;
  const movable = children.filter((c) => c.waiting === null);
  const waiting = children.filter((c) => c.waiting !== null);
  return {
    ...base,
    kind: "progress",
    scope: epic,
    targets: [epic],
    facts: {
      objective: objectiveOf(digest, epic, children),
      epic,
      // The approved plan's child set, completed and canceled work are not in the tick's snapshot: unread, not none.
      planned: null,
      current: children.map((c) => c.key).sort(byCodeUnit),
      stages,
      completed: null,
      canceled: null,
      noMovement: {
        movable: whole ? sinceLatest(movable, nowMs) : null,
        waiting: whole ? sinceLatest(waiting, nowMs) : null,
      },
      stalled:
        movable.length > 0 &&
        movable.every((c) => stalled(c, whole, nowMs, base.noMovementMs)),
    },
    evidence: children.map((c) => `item:${c.key}`).sort(byCodeUnit),
  };
}

/** The epic's objective as the ranking classed it, else its first classed child's. */
function objectiveOf(
  digest: ReviewDigest,
  epic: string,
  children: DigestItem[],
): string | null {
  const own = digest.items.find((i) => i.key === epic)?.objective ?? null;
  return own ?? children.find((c) => c.objective !== null)?.objective ?? null;
}

/** How long since the latest movement among `items`; `null` when there are none. */
function sinceLatest(items: DigestItem[], nowMs: number): number | null {
  if (items.length === 0) return null;
  return nowMs - Math.max(...items.map((i) => i.movedMs));
}

function epicsFindings(digest: ReviewDigest, base: Base): Finding[] {
  const epics = digest.epics;
  if (epics === null || !epics.complete) return [];
  const threshold = epicsThreshold(epics.closed28.length, digest.policy);
  if (epics.inProgress.length <= threshold) return [];
  return [
    {
      ...base,
      kind: "epics-in-flight",
      scope: digest.repo,
      targets: [],
      facts: {
        inProgress: [...epics.inProgress].sort(byCodeUnit),
        closed28: [...epics.closed28].sort(byCodeUnit),
        threshold,
        readAt: epics.readAt,
      },
      evidence: [...epics.inProgress].sort(byCodeUnit).map((k) => `item:${k}`),
    },
  ];
}
