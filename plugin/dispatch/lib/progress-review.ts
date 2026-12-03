/**
 * The progress review's stage
 * ([design](../../../design/priorities-and-overview.md#progress-review-proposals-after-mechanical-facts)).
 * It proposes; the tick or the person acts. It never picks, starts,
 * answers, re-ranks, files, changes a priority or changes configuration.
 *
 * A scheduled review is due when the host enabled it and `every` has passed
 * since the repository's last one. An input that hashes the same as the
 * last successful review's reuses its output, recorded as a reuse. A review
 * that would start more than `PROGRESS_REVIEW_STARTS_PER_HOUR` reviews on
 * the host in a rolling hour waits for a later tick, with that reason, and
 * is still due; a review that overruns `PROGRESS_REVIEW_DEADLINE_MS` keeps
 * no findings and records the `deadline` failure class. The priorities
 * skill runs the same review on demand, reusing an unchanged output unless
 * asked for a fresh one within the same budget.
 */
import type { Database } from "bun:sqlite";
import type { ReportCause } from "../../shared/closing-report.ts";
import { currentMs, isoFromMs } from "../../shared/time.ts";
import { newRecordId } from "./launches.ts";
import {
  buildDigest,
  carriedItems,
  type DigestInput,
  inputHash,
  type ReviewDigest,
  type ReviewSourceName,
  sourcesComplete,
  type UrgentReading,
} from "./progress-review-digest.ts";
import {
  type Finding,
  fingerprint,
  MECHANICAL_KINDS,
  mechanicalFindings,
} from "./progress-review-findings.ts";
import {
  keepFindings,
  lastReviewed,
  lastRun,
  pruneReviews,
  type RunTrigger,
  startsSince,
  writeRun,
} from "./progress-review-store.ts";
import { inTransaction } from "./state.ts";

/** How long one review may take. */
const PROGRESS_REVIEW_DEADLINE_MS = 60_000;
/** How many reviews the host starts in a rolling hour, across its repositories. */
export const PROGRESS_REVIEW_STARTS_PER_HOUR = 4;

const REPORT_SCHEMA = "progress-review-report/v1";

/** The review's report: which inputs were complete, its proposals and its failure class. */
export interface ReviewReport {
  schema: typeof REPORT_SCHEMA;
  repo: string;
  at: string;
  inputHash: string;
  /** The run whose output this is, when it was reused for an unchanged input. */
  reusedFrom: string | null;
  inputs: Array<{
    name: ReviewSourceName;
    complete: boolean;
    readAt: string | null;
    note?: string;
  }>;
  /** Every known Urgent issue, `none` only when the snapshot proves it, or the incomplete mark. */
  urgent: UrgentReading & { none: boolean };
  proposals: Array<Finding & { fingerprint: string }>;
  failureClass: Extract<ReportCause, "deadline" | "tool-failed"> | null;
  noMovementMs: number;
}

export type ReviewStatus =
  | { status: "not-due"; reason: string }
  | { status: "budget"; reason: string }
  | { status: "reused"; run: string; report: ReviewReport }
  | { status: "reviewed"; run: string; report: ReviewReport }
  | { status: "failed"; run: string; report: ReviewReport };

export interface ReviewOptions {
  trigger: RunTrigger;
  /** On demand: review again even when the input is unchanged. */
  fresh?: boolean;
  /** Scheduled: how long after the last review the next is due. */
  everyMs?: number;
  /** The clock the deadline is read from: the real one unless a test injects another. */
  clock?: () => number;
}

/**
 * Run one review of `input.repo`. `input.previous` is filled here from the
 * repository's last successful review. Its gates and its writes are one
 * write transaction, so two processes never both pass the hour's cap.
 */
export function reviewProgress(
  db: Database,
  input: Omit<DigestInput, "previous">,
  options: ReviewOptions,
): ReviewStatus {
  return inTransaction(db, () => reviewLocked(db, input, options));
}

function reviewLocked(
  db: Database,
  input: Omit<DigestInput, "previous">,
  options: ReviewOptions,
): ReviewStatus {
  const now = input.nowMs;
  const clock = options.clock ?? currentMs;
  const startedMs = clock();
  if (options.trigger === "scheduled") {
    const notDue = notDueYet(db, input.repo, now, options.everyMs ?? 0);
    if (notDue !== null) return notDue;
  }
  const prior = lastReviewed(db, input.repo);
  const full: DigestInput = { ...input, previous: previousOf(prior) };
  const hash = inputHash(full);
  if (prior !== null && prior.inputHash === hash && options.fresh !== true)
    return reuse(db, prior, input.repo, hash, now, options.trigger);
  const spent = budgetSpent(db, now);
  if (spent !== null) return spent;
  const digest = buildDigest(full);
  const findings = mechanicalFindings(digest, hash, now);
  const late = clock() - startedMs > PROGRESS_REVIEW_DEADLINE_MS;
  const report = reportOf(
    digest,
    hash,
    late ? [] : findings,
    late ? "deadline" : null,
    null,
  );
  const id = newRecordId();
  writeRun(db, {
    id,
    repo: input.repo,
    trigger: options.trigger,
    startedAtMs: now,
    endedAtMs: clock(),
    inputHash: hash,
    outcome: late ? "failed" : "reviewed",
    reusedFrom: null,
    digest,
    carried: late ? null : carriedItems(digest, full.previous, now),
    report: report as unknown as Record<string, unknown>,
  });
  if (!late)
    keepFindings(
      db,
      input.repo,
      { id, atMs: now },
      findings,
      resolvable(digest),
    );
  pruneReviews(db, now);
  return late
    ? { status: "failed", run: id, report }
    : { status: "reviewed", run: id, report };
}

/** What the last successful review left for the next; `null` when there is none. */
function previousOf(
  prior: ReturnType<typeof lastReviewed>,
): DigestInput["previous"] {
  if (prior === null || prior.carried === null) return null;
  return {
    runId: prior.id,
    inputHash: prior.inputHash,
    atMs: prior.startedAtMs,
    items: prior.carried,
  };
}

/** Why a scheduled review is not due: `every` has not passed since the repository's last run; `null` when it is due. */
function notDueYet(
  db: Database,
  repo: string,
  now: number,
  everyMs: number,
): Extract<ReviewStatus, { status: "not-due" }> | null {
  const last = lastRun(db, repo);
  if (last === null || now - last.startedAtMs >= everyMs) return null;
  return {
    status: "not-due",
    reason: `the last review was at ${isoFromMs(last.startedAtMs)}; the next is due ${isoFromMs(last.startedAtMs + everyMs)}`,
  };
}

/** Why no review may start now: the host's starts in the rolling hour are spent; `null` when one may. */
function budgetSpent(
  db: Database,
  now: number,
): Extract<ReviewStatus, { status: "budget" }> | null {
  if (startsSince(db, now - 3_600_000) < PROGRESS_REVIEW_STARTS_PER_HOUR)
    return null;
  return {
    status: "budget",
    reason: `the host started ${PROGRESS_REVIEW_STARTS_PER_HOUR} reviews in the last hour; the review stays due for the next tick`,
  };
}

/**
 * Whether a scheduled review of `repo` may run now: due, and the hour's
 * starts not spent. The status that holds it back, or `null`. The tick
 * reads what a review costs to read (the epics) only past this gate.
 */
export function scheduledGate(
  db: Database,
  repo: string,
  now: number,
  everyMs: number,
): ReviewStatus | null {
  return notDueYet(db, repo, now, everyMs) ?? budgetSpent(db, now);
}

/** Record the reuse of `prior`'s output for an unchanged input, and return it marked reused. */
function reuse(
  db: Database,
  prior: NonNullable<ReturnType<typeof lastReviewed>>,
  repo: string,
  hash: string,
  now: number,
  trigger: RunTrigger,
): ReviewStatus {
  const report = {
    ...(prior.report as unknown as ReviewReport),
    reusedFrom: prior.id,
  };
  const id = newRecordId();
  writeRun(db, {
    id,
    repo,
    trigger,
    startedAtMs: now,
    endedAtMs: now,
    inputHash: hash,
    outcome: "reused",
    reusedFrom: prior.id,
    digest: null,
    carried: null,
    report: report as unknown as Record<string, unknown>,
  });
  // Reuses add rows too: a repository that only ever reuses still keeps the retention.
  pruneReviews(db, now);
  return { status: "reused", run: id, report };
}

/**
 * The mechanical kinds a review that no longer makes them may resolve: only
 * where the readings they rest on were whole, so a partial reading never
 * says a finding went away.
 */
function resolvable(digest: ReviewDigest): string[] {
  const out: string[] = [];
  const whole = sourcesComplete(digest, ["tracker", "launches"]);
  for (const kind of MECHANICAL_KINDS) {
    if (kind === "epics-in-flight") {
      if (digest.epics?.complete === true) out.push(kind);
    } else if (whole) out.push(kind);
  }
  return out;
}

function reportOf(
  digest: ReviewDigest,
  hash: string,
  findings: readonly Finding[],
  failureClass: ReviewReport["failureClass"],
  reusedFrom: string | null,
): ReviewReport {
  return {
    schema: REPORT_SCHEMA,
    repo: digest.repo,
    at: digest.readAt,
    inputHash: hash,
    reusedFrom,
    inputs: digest.sources.map((s) => ({ ...s })),
    urgent: {
      ...digest.urgent,
      none: digest.urgent.complete && digest.urgent.issues.length === 0,
    },
    proposals: findings.map((f) => ({ ...f, fingerprint: fingerprint(f) })),
    failureClass,
    noMovementMs: digest.policy.noMovementMs,
  };
}

/** One line for the Urgent set: every issue, `none` when proven, or the incomplete mark. */
export function urgentLine(urgent: ReviewReport["urgent"]): string {
  const listed = urgent.issues
    .map(
      (i) =>
        `${i.key} (${i.waiting === null ? i.stage : `waiting: ${i.waiting}`}, last moved ${i.lastMovement})`,
    )
    .join("; ");
  if (!urgent.complete)
    return `Urgent: reading incomplete${listed === "" ? "" : `; known: ${listed}`}`;
  return urgent.none ? "Urgent: none" : `Urgent: ${listed}`;
}
