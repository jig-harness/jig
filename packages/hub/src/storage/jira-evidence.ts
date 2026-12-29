// Scope: what a dispatcher may report about a Jira project, and which evidence
// is news after the operator confirmed the project. The stop itself is the one
// that a source has for another Hub (`source-bindings.ts`).
import type { JiraEvidence } from "@jig/protocol/jira-claim";
import { sourceKindOf } from "@jig/protocol/source-kind";
import { sql } from "drizzle-orm/sql";
import type { TrackerSubject } from "../core/source-bindings/subjects.ts";
import { first, identifier, type Queries, refuse } from "./connection.ts";
import { type CheckedHost, parseStoredJson } from "./records.ts";
import { checkedGenerationAndGrant, grantStale } from "./replay.ts";
import { sourceItemOf } from "./work-id.ts";

/** How far this Hub's clock may run ahead of Jira's before evidence that was
 * written after a confirmation counts as older than it. */
const JIRA_CLOCK_MARGIN_MS = 300_000;
/** The most evidence kept for one project. Any beyond it is not kept, and stops
 * the project after the confirmation when a dispatcher reports it again. */
export const MAX_KEPT = 50;

/** Evidence, and the issue that shows it. */
export interface FoundEvidence extends JiraEvidence {
  readonly itemId: string;
}

/** Evidence by the project it is about, under the key of its subject. */
export type EvidenceBySource = Readonly<
  Record<string, readonly FoundEvidence[]>
>;

/** The claimed issue that a dispatcher speaks for. */
export interface JiraReporter extends CheckedHost {
  readonly authorityGeneration: number;
  readonly workId: string;
  readonly attempt: number;
  readonly leaseId: string;
}

export interface ClaimedIssue {
  readonly subject: TrackerSubject;
  readonly itemId: string;
}

/** The Jira issue that this work ID names. */
export function jiraIssueOf(workId: string): ClaimedIssue | undefined {
  const [, trackerInstanceId = ""] = workId.split(":");
  const ref = sourceItemOf(workId);
  if (!ref || sourceKindOf(trackerInstanceId) !== "jira") return undefined;
  const [trackerNamespace, itemId] = parseStoredJson(ref.item) as [
    string | null,
    string,
  ];
  return trackerNamespace === null
    ? undefined
    : {
        subject: { kind: "tracker", trackerInstanceId, trackerNamespace },
        itemId,
      };
}

/** Whether the host has this lease, or had it and nobody was given the issue
 * since. */
const isLatestLease = (db: Queries, input: JiraReporter): boolean => {
  const latest = first<{ lease_id: string; host_id: string; no: bigint }>(
    db,
    sql`SELECT lease_id,host_id,attempt_no AS no FROM attempt
      WHERE p='work' AND work_id=${identifier(input.workId)}
      ORDER BY attempt_no DESC LIMIT 1`,
  );
  return (
    latest?.lease_id === input.leaseId &&
    latest.host_id === input.hostId &&
    Number(latest.no) === input.attempt
  );
};

/** The issue that this host may speak for, or why it may not. What Jira holds
 * is not asked: only the Hub's own lease names the project. */
export function reportedIssue(
  db: Queries,
  input: JiraReporter,
  isServed: (subject: TrackerSubject) => boolean,
) {
  if (!checkedGenerationAndGrant(db, input)) return grantStale;
  const issue = jiraIssueOf(input.workId);
  return issue && isServed(issue.subject) && isLatestLease(db, input)
    ? ({ ok: true, ...issue } as const)
    : refuse("not-found");
}

/** Those of these lease IDs that this Hub gave out, for any work. */
export const leasesGivenOut = (
  db: Queries,
  leaseIds: readonly string[],
): readonly string[] =>
  db
    .all<{ id: string }>(
      sql`SELECT lease_id AS id FROM attempt WHERE p='work' AND lease_id IN (
        SELECT value FROM json_each(${JSON.stringify(leaseIds)})) ORDER BY lease_id`,
    )
    .map(({ id }) => id);

const isSame = (a: JiraEvidence, b: JiraEvidence) =>
  a.reason === b.reason && a.id === b.id;

/** The time from which on evidence is news, by Jira's clock. */
export const newsFrom = (confirmedAtMs: number): number =>
  Math.max(0, confirmedAtMs - JIRA_CLOCK_MARGIN_MS);

/** Whether the operator has not confirmed this evidence yet. The margin makes
 * some that they have seen look new, so that one is known by its ID. A comment
 * that was edited since is news. */
export const isNews = (
  evidence: JiraEvidence,
  confirmedAtMs: number,
  settled: readonly JiraEvidence[] = [],
): boolean =>
  evidence.atMs >= newsFrom(confirmedAtMs) &&
  !settled.some(
    (known) => isSame(known, evidence) && evidence.atMs <= known.atMs,
  );

/** The project's evidence with this one. The first one stays first, and an
 * edited comment takes the place of what it was. */
export function withEvidence(
  kept: readonly FoundEvidence[] = [],
  found: FoundEvidence,
): readonly FoundEvidence[] {
  const known = kept.find((one) => isSame(one, found));
  if (known)
    return found.atMs <= known.atMs
      ? kept
      : kept.map((one) => (one === known ? found : one));
  return kept.length >= MAX_KEPT ? kept : [...kept, found];
}

/** What the owner's record says of its Jira projects after a confirmation. */
export interface AfterWord {
  /** By project, what the confirmation covers although its time does not say so. */
  readonly settled?: EvidenceBySource;
  /** By project, an earlier time than the confirmation, from which on evidence
   * still counts there. */
  readonly earlier?: Readonly<Record<string, number>>;
  /** What stays stopped. */
  readonly otherHubs?: {
    readonly sinceMs: number;
    readonly seen: Readonly<Record<string, string>>;
    readonly evidence: EvidenceBySource;
  };
}

/** The evidence that is known by its ID after a confirmation: what was just read
 * comes first. The rest is older than `from`. No evidence is settled beyond the
 * confirmation, whatever time a dispatcher gave it: what Jira dates later under
 * the same ID is news. */
const settledOf = (
  read: readonly FoundEvidence[],
  known: readonly FoundEvidence[],
  from: number,
  confirmedAtMs: number,
): readonly FoundEvidence[] =>
  [...read, ...known]
    .filter(({ atMs }) => atMs >= newsFrom(from))
    .map((one) => ({ ...one, atMs: Math.min(one.atMs, confirmedAtMs) }))
    .filter(
      (one, at, all) => all.findIndex((other) => isSame(one, other)) === at,
    )
    .slice(0, MAX_KEPT);

/** What it said before. */
export type BeforeWord = Pick<AfterWord, "settled" | "earlier"> & {
  readonly otherHubs?: Pick<
    Partial<NonNullable<AfterWord["otherHubs"]>>,
    "seen" | "evidence"
  >;
};

/** From when on evidence counts in a project after a confirmation that does not
 * cover it in full: one that stays stopped, one whose list was full, and one
 * whose list was full before and that was not stopped again. */
function earlierTime(
  kept: readonly FoundEvidence[],
  isLeft: boolean,
  before: number | undefined,
  lastMs: number,
): number | undefined {
  if (isLeft || kept.length >= MAX_KEPT) return before ?? lastMs;
  return kept.length ? undefined : before;
}

const unlessEmpty = <Kept extends object>(kept: Kept): Kept | undefined =>
  Object.keys(kept).length ? kept : undefined;

/** What a confirmation at `confirmedAtMs` leaves of these projects. It speaks for
 * the configured ones, because the operator was shown no other: a stopped project
 * that is not configured stays as it is. One whose list was full keeps its
 * earlier time, at first `lastMs`, so that evidence beyond the list can still
 * stop it, until a confirmation covers a list that was not full. */
export function afterWord(
  { settled = {}, earlier = {}, otherHubs }: BeforeWord,
  confirmedAtMs: number,
  lastMs: number,
  isConfigured: (key: string) => boolean,
): AfterWord {
  const { seen = {}, evidence = {} } = otherHubs ?? {};
  const left = Object.keys(evidence).filter((key) => !isConfigured(key));
  const known: Record<string, readonly FoundEvidence[]> = {};
  const times: Record<string, number> = {};
  for (const key of new Set(
    [evidence, settled, earlier].flatMap(Object.keys),
  )) {
    const isLeft = left.includes(key);
    const kept = evidence[key] ?? [];
    const from = earlierTime(kept, isLeft, earlier[key], lastMs);
    if (from !== undefined) times[key] = from;
    const covered = settledOf(
      isLeft ? [] : kept,
      settled[key] ?? [],
      from ?? confirmedAtMs,
      confirmedAtMs,
    );
    if (covered.length) known[key] = covered;
  }
  const only = <Value>(values: Readonly<Record<string, Value>>) =>
    Object.fromEntries(
      Object.entries(values).filter(([key]) => left.includes(key)),
    );
  const still = unlessEmpty(only(evidence));
  const settledNow = unlessEmpty(known);
  const earlierNow = unlessEmpty(times);
  return {
    ...(settledNow && { settled: settledNow }),
    ...(earlierNow && { earlier: earlierNow }),
    ...(still && {
      otherHubs: { sinceMs: confirmedAtMs, seen: only(seen), evidence: still },
    }),
  };
}
