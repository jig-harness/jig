/**
 * The priorities skill's `review` mode: the dispatcher's progress review
 * (`dispatch/lib/progress-review.ts`), run on demand. It reads the
 * dispatcher's newest ranking of the repository (the tick's tracker
 * snapshot) and the line's records from the state database, and sends no
 * outside call. An unchanged input reuses the last review's output and says
 * so; `--fresh` reviews again within the same hourly budget. `--submit`
 * takes a pass's judgment findings and file drafts, checks each against the
 * closed schema and the review they were made from, and keeps them.
 *
 * It proposes only: it never picks, starts, answers, re-ranks, files,
 * changes a priority or changes configuration.
 */
import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isRecord } from "../../../../shared/guards.ts";
import { failed, ok, type Outcome } from "../../../../shared/outcome.ts";
import { currentIso, currentMs } from "../../../../shared/time.ts";
import { latestRanking } from "../../../../dispatch/lib/allocation-store.ts";
import { readMachineConfig } from "../../../../dispatch/lib/machine-config.ts";
import {
  DEFAULT_REVIEW_POLICY,
  type ReviewPolicy,
} from "../../../../dispatch/lib/progress-review-config.ts";
import type {
  EpicsReading,
  ReviewDigest,
} from "../../../../dispatch/lib/progress-review-digest.ts";
import {
  checkFinding,
  type Finding,
  FINDING_KINDS,
  fingerprint,
  MECHANICAL_KINDS,
} from "../../../../dispatch/lib/progress-review-findings.ts";
import {
  reviewProgress,
  type ReviewStatus,
  urgentLine,
} from "../../../../dispatch/lib/progress-review.ts";
import {
  checkDraft,
  type FileDraft,
  hasDraft,
  keepDraft,
  keepFindings,
  lastReviewed,
} from "../../../../dispatch/lib/progress-review-store.ts";
import { lineInputs } from "../../../../dispatch/lib/progress-review-tick.ts";
import { inTransaction } from "../../../../dispatch/lib/state.ts";

/** Run the review of `repo` on demand; the exit code. */
export function reviewOnDemand(
  db: Database,
  repo: string,
  opts: { fresh: boolean; json: boolean; epicsFile?: string },
): number {
  const ranking = latestRanking(db, repo);
  if (ranking === null) {
    console.log(
      `no ranking of ${repo} in the dispatcher's state yet: the review reads the tracker snapshot the owner host's tick ranked`,
    );
    return 1;
  }
  const epics = opts.epicsFile === undefined ? null : readEpics(opts.epicsFile);
  if (epics !== null && !epics.ok) {
    console.log(epics.failure.reason);
    return 1;
  }
  const policy = hostPolicy();
  if (!policy.ok) {
    console.log(policy.failure.reason);
    return 1;
  }
  const nowMs = currentMs();
  const readAt = currentIso();
  const status = reviewProgress(
    db,
    {
      repo,
      nowMs,
      policy: policy.value,
      tracker: {
        items: ranking.input.snapshot.items,
        readAt: ranking.input.snapshot.readAt,
        complete: trackerWhole(db, repo, ranking.inputHash),
      },
      priorities: {
        revision: ranking.input.records[0]?.revision ?? null,
        complete: ranking.input.allocationBlocked === null,
        readAt,
      },
      ranking: {
        inputHash: ranking.inputHash,
        readAt,
        objectives: Object.fromEntries(
          Object.entries(ranking.classes).map(([k, c]) => [k, c.objective]),
        ),
      },
      ...lineInputs(db, { slug: repo }),
      epics: epics === null ? null : epics.value,
    },
    { trigger: "on-demand", fresh: opts.fresh },
  );
  if (opts.json) console.log(JSON.stringify(status, null, 2));
  else printStatus(repo, status);
  return status.status === "reviewed" || status.status === "reused" ? 0 : 1;
}

/** The host's review policy from its machine file; the defaults where it has none. */
function hostPolicy(): Outcome<ReviewPolicy, string> {
  const machine = readMachineConfig();
  if (!machine.ok) return machine;
  return ok(machine.value?.progressReview?.policy ?? DEFAULT_REVIEW_POLICY);
}

/**
 * Whether the tracker reading behind ranking `hash` was whole: a scheduled
 * review of the same ranking recorded it. The ranking alone does not say,
 * so without such a review the reading counts as partial.
 */
function trackerWhole(db: Database, repo: string, hash: string): boolean {
  const last = lastReviewed(db, repo);
  const digest: ReviewDigest | null = last?.digest ?? null;
  if (digest === null || digest.ranking !== hash) return false;
  return digest.sources.find((s) => s.name === "tracker")?.complete === true;
}

/** The epics reading a caller gathered: `{inProgress, closed28, readAt, complete}`. */
function readEpics(file: string): Outcome<EpicsReading, "invalid"> {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(resolve(file), "utf8"));
  } catch (error) {
    return failed(
      "invalid",
      `${file} cannot be read: ${(error as Error).message}`,
    );
  }
  const strings = (v: unknown) =>
    Array.isArray(v) && v.every((s) => typeof s === "string");
  if (
    !isRecord(value) ||
    !strings(value.inProgress) ||
    !strings(value.closed28) ||
    typeof value.readAt !== "string" ||
    typeof value.complete !== "boolean"
  )
    return failed(
      "invalid",
      `${file} must hold inProgress and closed28 (lists of keys), readAt and complete`,
    );
  return ok({
    inProgress: value.inProgress as string[],
    closed28: value.closed28 as string[],
    readAt: value.readAt,
    complete: value.complete,
  });
}

function printStatus(repo: string, status: ReviewStatus): void {
  if (status.status === "not-due" || status.status === "budget") {
    console.log(`progress review of ${repo} not run: ${status.reason}`);
    return;
  }
  const { report } = status;
  console.log(
    status.status === "reused"
      ? `progress review of ${repo}: reused the output of review ${report.reusedFrom}, whose input is unchanged (--fresh reviews again)`
      : `progress review of ${repo}: ${status.status}, run ${status.run}`,
  );
  console.log(`  ${urgentLine(report.urgent)}`);
  for (const i of report.inputs)
    console.log(
      `  input ${i.name}: ${i.complete ? "complete" : "partial"}${i.readAt === null ? ", not read" : `, read ${i.readAt}`}${i.note === undefined ? "" : ` (${i.note})`}`,
    );
  for (const p of report.proposals)
    console.log(
      `  ${p.kind} ${p.scope}${p.targets.length === 0 ? "" : ` [${p.targets.join(", ")}]`} ${p.fingerprint}`,
    );
  if (report.failureClass !== null)
    console.log(`  failure class: ${report.failureClass}`);
}

const JUDGMENT_KINDS = FINDING_KINDS.filter(
  (k) => !MECHANICAL_KINDS.includes(k),
);

/**
 * Keep a pass's judgment findings and drafts for `repo`: every finding must
 * check against the closed schema, be a judgment kind, name the last
 * review's input hash and only targets that review read; every draft must
 * carry its filing checks. All or nothing. The exit code.
 */
export function submitReview(db: Database, repo: string, file: string): number {
  const read = readSubmission(file);
  if (!read.ok) {
    console.log(read.failure.reason);
    return 1;
  }
  const last = lastReviewed(db, repo);
  if (last === null || last.digest === null) {
    console.log(`no progress review of ${repo} to submit findings against`);
    return 1;
  }
  const checked = checkSubmission(
    db,
    repo,
    read.value,
    last.inputHash,
    last.digest,
  );
  if (!checked.ok) {
    console.log(`submission refused: ${checked.failure.reason}`);
    return 1;
  }
  const nowMs = currentMs();
  inTransaction(db, () => {
    for (const d of checked.value.drafts) keepDraft(db, repo, d, nowMs);
    keepFindings(
      db,
      repo,
      { id: last.id, atMs: nowMs },
      checked.value.findings,
      JUDGMENT_KINDS,
    );
  });
  console.log(
    `kept ${checked.value.findings.length} finding(s) and ${checked.value.drafts.length} file draft(s) for ${repo} against review ${last.id}`,
  );
  return 0;
}

interface Submission {
  findings: unknown[];
  drafts: unknown[];
}

function readSubmission(file: string): Outcome<Submission, "invalid"> {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(resolve(file), "utf8"));
  } catch (error) {
    return failed(
      "invalid",
      `${file} cannot be read: ${(error as Error).message}`,
    );
  }
  if (!isRecord(value) || !Array.isArray(value.findings))
    return failed(
      "invalid",
      `${file} must hold findings (a list) and may hold drafts`,
    );
  const drafts = value.drafts ?? [];
  if (!Array.isArray(drafts)) return failed("invalid", "drafts must be a list");
  return ok({ findings: value.findings, drafts });
}

function checkSubmission(
  db: Database,
  repo: string,
  submission: Submission,
  revision: string,
  digest: ReviewDigest,
): Outcome<{ findings: Finding[]; drafts: FileDraft[] }, "invalid"> {
  const drafts: FileDraft[] = [];
  for (const d of submission.drafts) {
    const draft = checkDraft(d);
    if (!draft.ok) return draft;
    drafts.push(draft.value);
  }
  const known = new Set([
    ...digest.items.map((i) => i.key),
    ...digest.needs.map((n) => n.target),
    ...(digest.epics?.inProgress ?? []),
  ]);
  const findings: Finding[] = [];
  for (const f of submission.findings) {
    const finding = checkFinding(f);
    if (!finding.ok) return finding;
    const one = finding.value;
    if (MECHANICAL_KINDS.includes(one.kind))
      return failed(
        "invalid",
        `a ${one.kind} finding is the review's own, not a pass's`,
      );
    if (one.inputRevision !== revision)
      return failed(
        "invalid",
        `a ${one.kind} finding was made from input ${one.inputRevision}, not the last review's ${revision}: read the digest again`,
      );
    const unknown = one.targets.filter((t) => !known.has(t));
    if (unknown.length > 0)
      return failed(
        "invalid",
        `targets the review did not read: ${unknown.join(", ")}`,
      );
    const draft = one.facts.draft;
    if (
      typeof draft === "string" &&
      !drafts.some((d) => d.id === draft) &&
      !hasDraft(db, repo, draft)
    )
      return failed(
        "invalid",
        `file draft ${draft} is neither submitted nor kept`,
      );
    findings.push(one);
  }
  for (const d of drafts)
    if (!findings.some((f) => fingerprint(f) === d.finding))
      return failed("invalid", `file draft ${d.id} names no submitted finding`);
  return ok({ findings, drafts });
}
