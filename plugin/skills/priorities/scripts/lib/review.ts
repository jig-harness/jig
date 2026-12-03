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
import {
  type DigestInput,
  type EpicsReading,
  type ReviewDigest,
  sourcesComplete,
} from "../../../../dispatch/lib/progress-review-digest.ts";
import {
  checkFinding,
  type Finding,
  FINDING_KINDS,
  fingerprint,
  MECHANICAL_KINDS,
} from "../../../../dispatch/lib/progress-review-findings.ts";
import {
  type ReviewReport,
  reviewProgress,
  type ReviewStatus,
  urgentLine,
} from "../../../../dispatch/lib/progress-review.ts";
import {
  checkDraft,
  draftFinding,
  type FileDraft,
  keepDraft,
  keepFindings,
  lastReviewed,
  scheduledTrackerWhole,
} from "../../../../dispatch/lib/progress-review-store.ts";
import { lineInputs } from "../../../../dispatch/lib/progress-review-tick.ts";
import { inTransaction } from "../../../../dispatch/lib/state.ts";

/** The `review` subcommand's options. */
export interface ReviewCommandOptions {
  fresh: boolean;
  json: boolean;
  epicsFile?: string;
  /** The host's review policy; read from its machine file when absent. */
  policy?: ReviewPolicy;
}

/** `review --submit <file>`, or a review on demand: the exit code. */
export function reviewCommand(
  db: Database,
  repo: string,
  opts: ReadonlyMap<string, string>,
): number {
  const submit = opts.get("submit");
  if (submit !== undefined) return submitReview(db, repo, submit);
  const epicsFile = opts.get("epics");
  return reviewOnDemand(db, repo, {
    fresh: opts.has("fresh"),
    json: opts.has("json"),
    ...(epicsFile === undefined ? {} : { epicsFile }),
  });
}

/** Run the review of `repo` on demand; the exit code. */
export function reviewOnDemand(
  db: Database,
  repo: string,
  opts: ReviewCommandOptions,
): number {
  const read = onDemandInput(db, repo, opts);
  if (!read.ok) {
    console.log(read.failure.reason);
    return 1;
  }
  const status = reviewProgress(db, read.value, {
    trigger: "on-demand",
    fresh: opts.fresh,
  });
  if (opts.json)
    console.log(
      JSON.stringify(
        { ...status, digest: digestOf(db, repo, status) },
        null,
        2,
      ),
    );
  else for (const line of statusLines(repo, status)) console.log(line);
  return status.status === "reviewed" || status.status === "reused" ? 0 : 1;
}

/**
 * The digest the output was made from: this review's, or the reused
 * review's; `null` for a review that failed or did not run, so no earlier
 * digest stands beside its report.
 */
function digestOf(
  db: Database,
  repo: string,
  status: ReviewStatus,
): ReviewDigest | null {
  if (status.status !== "reviewed" && status.status !== "reused") return null;
  return lastReviewed(db, repo)?.digest ?? null;
}

/** The review's input from the newest ranking, the line's records, the host's policy and the epics file. */
function onDemandInput(
  db: Database,
  repo: string,
  opts: ReviewCommandOptions,
): Outcome<Omit<DigestInput, "previous">, string> {
  const ranking = latestRanking(db, repo);
  if (ranking === null)
    return failed(
      "no-ranking",
      `no ranking of ${repo} in the dispatcher's state yet: the review reads the tracker snapshot the owner host's tick ranked`,
    );
  const policy = opts.policy === undefined ? hostPolicy() : ok(opts.policy);
  if (!policy.ok) return policy;
  const epics = optionalEpics(opts.epicsFile);
  if (!epics.ok) return epics;
  const readAt = currentIso();
  return ok({
    repo,
    nowMs: currentMs(),
    policy: policy.value,
    tracker: {
      items: ranking.input.snapshot.items,
      readAt: ranking.input.snapshot.readAt,
      // The ranking alone does not say its reading was whole: a scheduled review of it does.
      complete: scheduledTrackerWhole(db, repo, ranking.inputHash),
      population: "pickups",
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
    epics: epics.value,
  });
}

function optionalEpics(
  file: string | undefined,
): Outcome<EpicsReading | null, "invalid"> {
  return file === undefined ? ok(null) : readEpics(file);
}

/** The host's review policy from its machine file; the defaults where it has none. */
function hostPolicy(): Outcome<ReviewPolicy, string> {
  const machine = readMachineConfig();
  if (!machine.ok) return machine;
  return ok(machine.value?.progressReview?.policy ?? DEFAULT_REVIEW_POLICY);
}

/** The epics reading a caller gathered: `{inProgress, closed28, readAt, complete}`. */
function readEpics(file: string): Outcome<EpicsReading, "invalid"> {
  const value = readJson(file);
  if (!value.ok) return value;
  if (!isEpicsReading(value.value))
    return failed(
      "invalid",
      `${file} must hold inProgress and closed28 (lists of keys), readAt and complete`,
    );
  const { inProgress, closed28, readAt, complete } = value.value;
  return ok({ inProgress, closed28, readAt, complete });
}

function isEpicsReading(value: unknown): value is EpicsReading {
  return (
    isRecord(value) &&
    isStrings(value.inProgress) &&
    isStrings(value.closed28) &&
    typeof value.readAt === "string" &&
    typeof value.complete === "boolean"
  );
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((s) => typeof s === "string");
}

/** A JSON file's value, or why it cannot be read. */
function readJson(file: string): Outcome<unknown, "invalid"> {
  try {
    const value: unknown = JSON.parse(readFileSync(resolve(file), "utf8"));
    return ok(value);
  } catch (error) {
    return failed(
      "invalid",
      `${file} cannot be read: ${(error as Error).message}`,
      error,
    );
  }
}

/** The review's report as lines for a person. */
function statusLines(repo: string, status: ReviewStatus): string[] {
  if (status.status === "not-due" || status.status === "budget")
    return [`progress review of ${repo} not run: ${status.reason}`];
  const { report } = status;
  return [
    status.status === "reused"
      ? `progress review of ${repo}: reused the output of review ${report.reusedFrom}, whose input is unchanged (--fresh reviews again)`
      : `progress review of ${repo}: ${status.status}, run ${status.run}`,
    `  ${urgentLine(report.urgent)}`,
    ...report.inputs.map(inputLine),
    ...report.proposals.map(
      (p) => `  ${p.kind} ${p.scope}${targetsText(p.targets)} ${p.fingerprint}`,
    ),
    ...(report.failureClass === null
      ? []
      : [`  failure class: ${report.failureClass}`]),
  ];
}

function inputLine(i: ReviewReport["inputs"][number]): string {
  const read = i.readAt === null ? ", not read" : `, read ${i.readAt}`;
  const note = i.note === undefined ? "" : ` (${i.note})`;
  return `  input ${i.name}: ${i.complete ? "complete" : "partial"}${read}${note}`;
}

function targetsText(targets: string[]): string {
  return targets.length === 0 ? "" : ` [${targets.join(", ")}]`;
}

const JUDGMENT_KINDS = FINDING_KINDS.filter(
  (k) => !MECHANICAL_KINDS.includes(k),
);

/**
 * Keep a pass's judgment findings and drafts for `repo`: the submission and
 * every finding must name the last review's input hash; every finding must
 * check against the closed schema, be a judgment kind and name only targets
 * that review read; every draft must carry its filing checks and be linked
 * only by the finding it names. All or nothing. The exit code.
 */
export function submitReview(db: Database, repo: string, file: string): number {
  const read = readSubmission(file);
  if (!read.ok) {
    console.log(read.failure.reason);
    return 1;
  }
  // One transaction, so no review lands between the checks and the writes.
  const kept = inTransaction(db, () => keepSubmission(db, repo, read.value));
  console.log(kept.ok ? kept.value : kept.failure.reason);
  return kept.ok ? 0 : 1;
}

/** Check a submission against the repository's last review and keep it: what was kept, or why it is refused. */
function keepSubmission(
  db: Database,
  repo: string,
  submission: Submission,
): Outcome<string, "invalid"> {
  const last = lastReviewed(db, repo);
  if (last === null || last.digest === null)
    return failed(
      "invalid",
      `no progress review of ${repo} to submit findings against`,
    );
  const checked = checkSubmission(
    db,
    repo,
    submission,
    last.inputHash,
    last.digest,
  );
  if (!checked.ok)
    return failed("invalid", `submission refused: ${checked.failure.reason}`);
  const nowMs = currentMs();
  const { findings, drafts } = checked.value;
  for (const d of drafts) keepDraft(db, repo, d, nowMs);
  keepFindings(
    db,
    repo,
    { id: last.id, atMs: nowMs },
    findings,
    resolvable(last.digest, submission.covers),
  );
  return ok(
    `kept ${findings.length} finding(s) and ${drafts.length} file draft(s) for ${repo} against review ${last.id}`,
  );
}

/**
 * The judgment kinds a submission may resolve: only those it lists in
 * `covers`, and none unless the review's tracker, launch and needs
 * readings were whole, so a partial reading never says a finding went away.
 */
function resolvable(digest: ReviewDigest, covers: readonly string[]): string[] {
  return sourcesComplete(digest, ["tracker", "launches", "needs"])
    ? [...covers]
    : [];
}

interface Submission {
  /** The input hash of the review the pass judged. */
  inputRevision: string;
  findings: unknown[];
  drafts: unknown[];
  /** The judgment kinds the pass judged whole: an open finding of one it no longer makes is resolved. */
  covers: string[];
}

function readSubmission(file: string): Outcome<Submission, "invalid"> {
  const value = readJson(file);
  if (!value.ok) return value;
  const v = value.value;
  if (
    !isRecord(v) ||
    !Array.isArray(v.findings) ||
    typeof v.inputRevision !== "string"
  )
    return failed(
      "invalid",
      `${file} must hold inputRevision (the reviewed input hash) and findings (a list), and may hold drafts`,
    );
  const drafts = v.drafts ?? [];
  if (!Array.isArray(drafts)) return failed("invalid", "drafts must be a list");
  const covers = coversOf(v.covers ?? []);
  if (!covers.ok) return covers;
  return ok({
    inputRevision: v.inputRevision,
    findings: v.findings,
    drafts,
    covers: covers.value,
  });
}

function coversOf(value: unknown): Outcome<string[], "invalid"> {
  if (
    isStrings(value) &&
    value.every((k) => JUDGMENT_KINDS.includes(k as never))
  )
    return ok(value);
  return failed(
    "invalid",
    `covers must list judgment kinds (${JUDGMENT_KINDS.join(", ")})`,
  );
}

function checkSubmission(
  db: Database,
  repo: string,
  submission: Submission,
  revision: string,
  digest: ReviewDigest,
): Outcome<{ findings: Finding[]; drafts: FileDraft[] }, "invalid"> {
  // An empty submission resolves findings too, so it names its review itself.
  if (submission.inputRevision !== revision)
    return failed(
      "invalid",
      `made from input ${submission.inputRevision}, not the last review's ${revision}: read the digest again`,
    );
  const drafts = checkAll(submission.drafts, checkDraft);
  if (!drafts.ok) return drafts;
  const known = new Set([
    ...digest.items.map((i) => i.key),
    ...digest.needs.map((n) => n.target),
    ...(digest.epics?.inProgress ?? []),
  ]);
  const draftOf = (id: string) =>
    drafts.value.find((d) => d.id === id)?.finding ??
    draftFinding(db, repo, id);
  const findings = checkAll(submission.findings, (f) =>
    checkJudgment(f, { revision, known, draftOf }),
  );
  if (!findings.ok) return findings;
  const orphan = drafts.value.find(
    (d) => !findings.value.some((f) => fingerprint(f) === d.finding),
  );
  if (orphan !== undefined)
    return failed(
      "invalid",
      `file draft ${orphan.id} names no submitted finding`,
    );
  return ok({ findings: findings.value, drafts: drafts.value });
}

/** Every value checked, or the first refusal. */
function checkAll<T>(
  values: unknown[],
  check: (v: unknown) => Outcome<T, "invalid">,
): Outcome<T[], "invalid"> {
  const out: T[] = [];
  for (const v of values) {
    const one = check(v);
    if (!one.ok) return one;
    out.push(one.value);
  }
  return ok(out);
}

/** What a judgment finding is checked against: the review it was made from and the drafts. */
interface Against {
  revision: string;
  known: ReadonlySet<string>;
  /** The fingerprint of the finding a draft proposes a fix for; `null` for no such draft. */
  draftOf: (id: string) => string | null;
}

/** One judgment finding: the closed schema, a pass's kind, the last review's input, targets it read, its own draft. */
function checkJudgment(
  value: unknown,
  against: Against,
): Outcome<Finding, "invalid"> {
  const finding = checkFinding(value);
  if (!finding.ok) return finding;
  const problem = judgmentProblem(finding.value, against);
  return problem === null ? finding : failed("invalid", problem);
}

function judgmentProblem(f: Finding, against: Against): string | null {
  if (MECHANICAL_KINDS.includes(f.kind))
    return `a ${f.kind} finding is the review's own, not a pass's`;
  if (f.inputRevision !== against.revision)
    return `a ${f.kind} finding was made from input ${f.inputRevision}, not the last review's ${against.revision}: read the digest again`;
  const unknown = f.targets.filter((t) => !against.known.has(t));
  if (unknown.length > 0)
    return `targets the review did not read: ${unknown.join(", ")}`;
  return draftProblem(f, against.draftOf);
}

/** Why the draft a finding links is not its own: unknown, or proposed for another finding. */
function draftProblem(f: Finding, draftOf: Against["draftOf"]): string | null {
  const draft = f.facts.draft;
  if (typeof draft !== "string") return null;
  const proposed = draftOf(draft);
  if (proposed === null)
    return `file draft ${draft} is neither submitted nor kept`;
  return proposed === fingerprint(f)
    ? null
    : `file draft ${draft} proposes a fix for another finding`;
}
