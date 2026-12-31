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
/** The most evidence kept for one project. Of any beyond it the stop only says
 * that it came. */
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

/** Whether the list has this comment or entry, at whatever time. */
export const isListed = (
  kept: readonly FoundEvidence[],
  found: JiraEvidence,
): boolean => kept.some((one) => isSame(one, found));

/** What stops an owner's sources. */
export interface KeptStops {
  readonly sinceMs: number;
  readonly seen: Readonly<Record<string, string>>;
  readonly evidence?: EvidenceBySource;
  /** The projects of which more evidence came than their list has room for. */
  readonly unlisted?: Readonly<Record<string, true>>;
  /** The time from which on evidence counts in a project that stayed stopped
   * while the operator confirmed the others, because it was not configured. The
   * first confirmation that covers the project ends it with the stop. */
  readonly ownSinceMs?: Readonly<Record<string, number>>;
}

/** What stops one Jira project. */
export interface KeptStop {
  readonly evidence?: readonly FoundEvidence[];
  /** More came than the list has room for, and nobody can say what. */
  readonly hasUnlisted?: true;
}

export const stopOf = (
  stops: KeptStops | undefined,
  key: string,
): KeptStop | undefined => {
  const evidence = stops?.evidence?.[key];
  return (
    evidence && {
      evidence,
      ...(stops?.unlisted?.[key] ? { hasUnlisted: true } : {}),
    }
  );
};

/** The evidence that is known by its ID after a confirmation: what was just read
 * comes first. The rest is older by its time. No evidence is settled beyond the
 * confirmation, whatever time a dispatcher gave it: what Jira dates later under
 * the same ID is news. */
const settledOf = (
  read: readonly FoundEvidence[],
  known: readonly FoundEvidence[],
  confirmedAtMs: number,
  sinceMs = confirmedAtMs,
): readonly FoundEvidence[] =>
  [...read, ...known]
    .filter(({ atMs }) => atMs >= newsFrom(sinceMs))
    .map((one) => ({ ...one, atMs: Math.min(one.atMs, confirmedAtMs) }))
    .filter(
      (one, at, all) => all.findIndex((other) => isSame(one, other)) === at,
    )
    .slice(0, MAX_KEPT);

const unlessEmpty = <Kept extends object>(kept: Kept): Kept | undefined =>
  Object.keys(kept).length ? kept : undefined;

/** What the owner's record says after a confirmation at `confirmedAtMs`. It
 * speaks for the configured projects, because the operator was shown no other: a
 * stopped project that is not configured stays stopped, with what is kept of it
 * and its own time, at first `lastMs`, when the operator spoke for all before.
 * `settled` is what the confirmation covers although its time does not say so. */
export function afterWord(
  {
    settled = {},
    otherHubs,
  }: { readonly settled?: EvidenceBySource; readonly otherHubs?: KeptStops },
  confirmedAtMs: number,
  lastMs: number,
  isConfigured: (key: string) => boolean,
): { readonly settled?: EvidenceBySource; readonly otherHubs?: KeptStops } {
  const { seen = {}, evidence = {}, unlisted = {} } = otherHubs ?? {};
  const left = Object.keys(evidence).filter((key) => !isConfigured(key));
  const ownSinceMs = Object.fromEntries(
    left.map((key) => [key, otherHubs?.ownSinceMs?.[key] ?? lastMs]),
  );
  const only = <Value>(values: Readonly<Record<string, Value>>) =>
    Object.fromEntries(
      Object.entries(values).filter(([key]) => left.includes(key)),
    );
  const known = unlessEmpty(
    Object.fromEntries(
      [...new Set([evidence, settled].flatMap(Object.keys))]
        .map((key) => {
          const read = left.includes(key) ? [] : (evidence[key] ?? []);
          return [
            key,
            settledOf(read, settled[key] ?? [], confirmedAtMs, ownSinceMs[key]),
          ] as const;
        })
        .filter(([, covered]) => covered.length),
    ),
  );
  const still = unlessEmpty(only(evidence));
  const stillUnlisted = unlessEmpty(only(unlisted));
  return {
    ...(known && { settled: known }),
    ...(still && {
      otherHubs: {
        sinceMs: confirmedAtMs,
        seen: only(seen),
        evidence: still,
        ownSinceMs,
        ...(stillUnlisted && { unlisted: stillUnlisted }),
      },
    }),
  };
}
