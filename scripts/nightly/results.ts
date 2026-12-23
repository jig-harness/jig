// Scope: reading the nightly run's per-invocation result files written by
// scripts/test.ts (scripts/selection-audit/records.ts reads them too). Kept
// free of the report's GitHub and tracker imports so every test run does not
// load them.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../../lib/record.ts";
import { PLATFORMS } from "./baseline.ts";
import type { NightlyResult, StaleEntry } from "./classify.ts";
import type { TestId } from "./baseline.ts";

const isTest = (value: unknown): value is TestId =>
  isRecord(value) &&
  typeof value.file === "string" &&
  typeof value.name === "string";

const isStale = (value: unknown): value is StaleEntry =>
  isRecord(value) &&
  isTest(value) &&
  typeof value.issue === "string" &&
  (value.failure === undefined || typeof value.failure === "string");

const VERDICTS = ["passed", "known", "new", "unexplained"];

const isTests = (value: unknown, each: (item: unknown) => boolean) =>
  Array.isArray(value) && value.every(each);

/** Whether a result's lists of tests are each well formed. */
const listsTests = (value: Record<string, unknown>) =>
  isTests(value.newFailures, isTest) &&
  isTests(value.knownFailures, isTest) &&
  isTests(value.stale, isStale) &&
  (value.unconfirmed === undefined || isTests(value.unconfirmed, isStale));

function isResult(value: unknown): value is NightlyResult {
  if (!isRecord(value)) return false;
  const named = typeof value.job === "string";
  const where = (PLATFORMS as readonly string[]).includes(
    String(value.platform),
  );
  const ended =
    Number.isInteger(value.status) && VERDICTS.includes(String(value.verdict));
  const said = value.detail === undefined || typeof value.detail === "string";
  return named && where && ended && said && listsTests(value);
}

/** The run's job listing: the run's jobs, or why it could not be read. */
export type RunJobList =
  | { ok: true; jobs: Array<Record<string, unknown>> }
  | { ok: false; reason: string };

/** The run and job statuses the GitHub API reports. */
export const RUN_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "in_progress",
  "completed",
  "waiting",
  "requested",
  "pending",
]);

const isPositiveInteger = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0;

/** Whether a step row is well formed: its name and conclusion are readable. */
const isStepRow = (step: unknown): boolean =>
  isRecord(step) &&
  typeof step.name === "string" &&
  (step.conclusion === undefined ||
    step.conclusion === null ||
    typeof step.conclusion === "string");

const isJobEntry = (job: unknown): job is Record<string, unknown> =>
  isRecord(job) &&
  isPositiveInteger(job.id) &&
  typeof job.name === "string" &&
  typeof job.status === "string" &&
  (job.conclusion === null || typeof job.conclusion === "string") &&
  (job.status !== "completed" || typeof job.conclusion === "string") &&
  (job.steps === undefined ||
    (Array.isArray(job.steps) && job.steps.every(isStepRow)));

/** Whether a job entry names itself and reports a status GitHub does not. */
const hasUnrecognisedStatus = (job: unknown): boolean =>
  isRecord(job) &&
  typeof job.name === "string" &&
  typeof job.status === "string" &&
  !RUN_STATUSES.has(job.status);

/**
 * Parse a workflow run's job listing response; every job entry must be well
 * formed, every job id distinct and the listing complete, or the run's failed
 * jobs cannot be told.
 */
export function parseRunJobList(stdout: string): RunJobList {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    return { ok: false, reason: "the run's job listing was not JSON" };
  }
  if (!isRecord(value) || !Array.isArray(value.jobs))
    return {
      ok: false,
      reason: "the run's job listing was malformed or incomplete",
    };
  const listed = value.jobs as unknown[];
  const unrecognised = listed.find(hasUnrecognisedStatus);
  if (isRecord(unrecognised))
    return {
      ok: false,
      reason: `job ${String(unrecognised.name)} has the unrecognised status ${String(unrecognised.status)}`,
    };
  if (!listed.every(isJobEntry))
    return {
      ok: false,
      reason: "the run's job listing was malformed or incomplete",
    };
  const jobs = listed as Array<Record<string, unknown>>;
  if (
    new Set(jobs.map((job) => job.id)).size !== jobs.length ||
    value.total_count !== jobs.length
  )
    return {
      ok: false,
      reason: "the run's job listing was malformed or incomplete",
    };
  return { ok: true, jobs };
}

/** Every result file in `dir`; one that cannot be read is named in `unreadable`. */
export function readResults(dir: string): {
  results: NightlyResult[];
  unreadable: string[];
} {
  const results: NightlyResult[] = [];
  const unreadable: string[] = [];
  if (!existsSync(dir)) return { results, unreadable };
  for (const name of readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .sort()) {
    try {
      const value: unknown = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (isResult(value)) results.push(value);
      else unreadable.push(name);
    } catch {
      unreadable.push(name);
    }
  }
  return { results, unreadable };
}
