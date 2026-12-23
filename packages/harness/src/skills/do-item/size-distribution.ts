#!/usr/bin/env bun
/**
 * Print the authored size of a window of merged pull requests, grouped by
 * the linked issue's size and kind of work, and the share over a budget,
 * so a repository can choose `pull_requests.size_budget` and
 * `pull_requests.size_ranges` from its own merged history.
 *
 * Usage:
 *     jig skill do-item size-distribution [--ref <ref>] [--days <n> |
 *                          --since <date> [--until <date>] | --all]
 *                          [--limit <n>] [--max-lookups <n>]
 *                          [--timeout <seconds>] [--budget <n>]
 *                          [--no-enrich] [--json]
 *
 * Merged pull requests are identified offline from first-parent commit
 * subjects matching `Merge pull request #n` or trailing `(#n)` (an incomplete
 * heuristic compared to forge PR records). Their authored size is measured
 * against the commit's first parent (`git show -m --first-parent --numstat -z`)
 * using exclusion rules snapshotted once from the resolved integration ref.
 * Linked issues follow `pull_requests.issue_link` and the configured tracker's
 * key shape; metadata is read through the configured tracker adapter and
 * `deriveType`.
 *
 * Exit codes: 0 printed; 1 git or history could not be read, or all matched
 * samples failed to measure; 2 usage.
 */
import {
  consumerRoot,
  readConfig,
  remoteName,
} from "../../../../../plugin/shared/consumer.ts";
import { baseBranch } from "../../../../../plugin/shared/drive/overlay.ts";
import {
  type PrPolicy,
  prPolicy,
} from "../../../../../plugin/shared/drive/pr-policy.ts";
import { git } from "../../../../../plugin/shared/drive/proc.ts";
import { JigError, swallow } from "../../../../../plugin/shared/errors.ts";
import { formatJson } from "../../../../../plugin/shared/json-out.ts";
import {
  parseArgs,
  runEntry,
} from "../../../../../plugin/shared/pickup/cli.ts";
import { currentMs, parseMs } from "../../../../../plugin/shared/time.ts";
import {
  homeRepo,
  remoteUrl,
  slug,
} from "../../../../../plugin/shared/tracker/github/refs.ts";
import {
  type IssueKeys,
  issueKeysOf,
  numberKeys,
} from "../../../../../plugin/shared/tracker/keys.ts";
import { trackerConfigFrom } from "../../../../../plugin/shared/tracker/config.ts";
import type {
  Issue,
  Tracker,
} from "../../../../../plugin/shared/tracker/port.ts";
import { isUnavailable } from "../../../../../plugin/shared/tracker/unavailable.ts";
import { openTracker } from "../../shared/tracker/index.ts";
import { deriveType, typeSettings } from "./determine_type.ts";
import {
  measureChangeZ,
  readCommitUncountedRules,
  type UncountedRule,
} from "./lib/change-size.ts";
import {
  formatDistribution,
  formatRangesYaml,
  issueKeysIn,
  type MergedSample,
  parsePrSubject,
  rangesFrom,
  selectIssueMeta,
  selectPrCommits,
  summarize,
} from "./lib/size-distribution.ts";

const USAGE =
  "usage: jig skill do-item size-distribution [--ref <ref>] [--days <n> | --since <date> [--until <date>] | --all] [--limit <n>] [--max-lookups <n>] [--timeout <seconds>] [--budget <n>] [--no-enrich] [--json]";

const DEFAULT_DAYS = 90;
const DEFAULT_LIMIT = 200;
const DEFAULT_TIMEOUT_SEC = 60;
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

interface Options {
  json: boolean;
  enrich: boolean;
  all: boolean;
  ref: string | null;
  days: number;
  since: string | null;
  until: string | null;
  limit: number | null;
  maxLookups: number;
  timeoutSec: number;
  budget: number | null;
}

function parseSafeInt(
  values: ReadonlyMap<string, string>,
  name: string,
  min: number,
): number | string | null {
  const raw = values.get(name);
  if (raw === undefined) return null;
  if (!/^\d+$/.test(raw))
    return `${USAGE}\n--${name} must be a safe whole number of ${min} or more`;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min)
    return `${USAGE}\n--${name} must be a safe whole number of ${min} or more`;
  return n;
}

function parseDateBound(
  name: string,
  raw: string | undefined,
): number | string | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  const normalized = DATE_ONLY_RE.test(trimmed)
    ? `${trimmed}T00:00:00Z`
    : trimmed;
  try {
    const ms = parseMs(normalized);
    if (!Number.isFinite(ms))
      return `${USAGE}\n--${name} must be a valid ISO date (YYYY-MM-DD or ISO-8601 timestamp)`;
    return ms;
  } catch (error) {
    swallow(error, "reporting invalid CLI date bound");
    return `${USAGE}\n--${name} must be a valid ISO date (YYYY-MM-DD or ISO-8601 timestamp)`;
  }
}

/** Why the window flags cannot be used together or read, or `null`. */
function windowProblem(
  values: ReadonlyMap<string, string>,
  all: boolean,
): string | null {
  const hasDays = values.has("days");
  const hasSince = values.has("since");
  if (all && (hasDays || hasSince || values.has("until")))
    return `${USAGE}\n--all cannot be combined with --days, --since or --until`;
  if (hasDays && hasSince)
    return `${USAGE}\n--days cannot be combined with --since`;
  const sinceMs = parseDateBound("since", values.get("since"));
  if (typeof sinceMs === "string") return sinceMs;
  const untilMs = parseDateBound("until", values.get("until"));
  if (typeof untilMs === "string") return untilMs;
  return sinceMs !== null && untilMs !== null && sinceMs > untilMs
    ? `${USAGE}\n--since must not be after --until`
    : null;
}

const COUNT_FLAGS = [
  "days",
  "limit",
  "max-lookups",
  "timeout",
  "budget",
] as const;

/** Every whole-number flag, `null` where absent, or the first one's usage error. */
function parseCounts(
  values: ReadonlyMap<string, string>,
): Record<(typeof COUNT_FLAGS)[number], number | null> | string {
  const counts: Record<(typeof COUNT_FLAGS)[number], number | null> = {
    days: null,
    limit: null,
    "max-lookups": null,
    timeout: null,
    budget: null,
  };
  for (const name of COUNT_FLAGS) {
    const count = parseSafeInt(values, name, 1);
    if (typeof count === "string") return count;
    counts[name] = count;
  }
  return counts;
}

function parse(argv: string[]): Options | string {
  const parsed = parseArgs(argv, {
    flags: ["json", "all", "no-enrich"],
    values: [
      "ref",
      "days",
      "since",
      "until",
      "limit",
      "max-lookups",
      "timeout",
      "budget",
    ],
    noPositional: true,
    usage: USAGE,
  });
  if (!parsed.ok) return parsed.message;
  const values = parsed.args.values;
  const all = parsed.args.flags.has("all");
  const problem = windowProblem(values, all);
  if (problem !== null) return problem;
  const counts = parseCounts(values);
  if (typeof counts === "string") return counts;
  const limit = counts.limit ?? (all ? null : DEFAULT_LIMIT);
  return {
    json: parsed.args.flags.has("json"),
    all,
    enrich: !parsed.args.flags.has("no-enrich"),
    ref: values.get("ref")?.trim() || null,
    days: counts.days ?? DEFAULT_DAYS,
    since: values.get("since")?.trim() ?? null,
    until: values.get("until")?.trim() ?? null,
    limit,
    maxLookups: counts["max-lookups"] ?? limit ?? DEFAULT_LIMIT,
    timeoutSec: counts.timeout ?? DEFAULT_TIMEOUT_SEC,
    budget: counts.budget,
  };
}

interface Commit {
  sha: string;
  pr: number;
  kind: "merge" | "squash";
  body: string;
}

interface ResolvedRef {
  ref: string;
  sha: string;
  warning: string | null;
}

async function resolveIntegrationRef(
  root: string,
  explicit: string | null,
): Promise<ResolvedRef> {
  const candidates: { ref: string; fallbackWarning: string | null }[] = [];
  if (explicit !== null) {
    candidates.push({ ref: explicit, fallbackWarning: null });
  } else {
    const remote = remoteName(root);
    let base: string | null = null;
    try {
      base = await baseBranch(root);
    } catch (error) {
      swallow(error, "falling back when integration branch cannot be resolved");
    }
    if (base !== null) {
      candidates.push({
        ref: `refs/remotes/${remote}/${base}`,
        fallbackWarning: null,
      });
      candidates.push({ ref: base, fallbackWarning: null });
    }
    candidates.push({
      ref: "HEAD",
      fallbackWarning:
        "integration ref was not found locally; walking HEAD instead (pass --ref <ref> to specify one)",
    });
  }
  for (const c of candidates) {
    const r = await git(
      ["-C", root, "rev-parse", "--verify", "--quiet", `${c.ref}^{commit}`],
      { stderr: "pipe" },
    );
    const sha = r.stdout.trim();
    if (r.code === 0 && /^[0-9a-f]{40}$/.test(sha))
      return { ref: c.ref, sha, warning: c.fallbackWarning };
  }
  throw new JigError(
    "size-distribution-failed",
    explicit !== null
      ? `ref ${explicit} does not resolve to a commit`
      : "could not resolve an integration ref or HEAD",
  );
}

interface CommitHistory {
  commits: Commit[];
  scannedCommits: number;
  truncated: boolean;
}

/** The `git log` date bounds of the chosen window. */
function windowArgs(opts: Options): string[] {
  const args: string[] = [];
  if (!opts.all) args.push(`--since=${opts.since ?? `${opts.days} days ago`}`);
  if (opts.until !== null) args.push(`--until=${opts.until}`);
  return args;
}

async function mergedCommits(
  root: string,
  sha: string,
  opts: Options,
): Promise<CommitHistory> {
  const r = await git(
    [
      "-C",
      root,
      "log",
      "--first-parent",
      "--format=%H%x1f%cI%x1f%s%x1f%b%x1e",
      ...windowArgs(opts),
      sha,
    ],
    { stderr: "pipe" },
  );
  if (r.code !== 0 || r.timedOut || r.spawnFailed)
    throw new JigError(
      "size-distribution-failed",
      `git log failed${r.stderrTail.trim() === "" ? "" : `: ${r.stderrTail.trim()}`}`,
    );
  const candidates: Commit[] = [];
  let scannedCommits = 0;
  for (const block of r.stdout.split("\x1e")) {
    const found = commitOf(block);
    if (found === null) continue;
    scannedCommits += 1;
    if (found.parsed !== null) candidates.push(found.parsed);
  }
  const deduped = selectPrCommits(candidates);
  const truncated = opts.limit !== null && deduped.length > opts.limit;
  return {
    commits: opts.limit === null ? deduped : deduped.slice(0, opts.limit),
    scannedCommits,
    truncated,
  };
}

function commitOf(block: string): { parsed: Commit | null } | null {
  const trimmed = block.trim();
  if (trimmed === "") return null;
  const [sha, , subject, body = ""] = trimmed.split("\x1f");
  if (sha === undefined || subject === undefined) return null;
  const match = parsePrSubject(subject);
  return {
    parsed:
      match === null ? null : { sha, pr: match.pr, kind: match.kind, body },
  };
}

type LineMeasurement =
  | { ok: true; lines: number }
  | { ok: false; error: string };

async function authoredLines(
  root: string,
  sha: string,
  rules: readonly UncountedRule[],
): Promise<LineMeasurement> {
  const r = await git(
    [
      "-C",
      root,
      "show",
      "-m",
      "--first-parent",
      "--numstat",
      "-z",
      "--find-renames",
      "--format=",
      sha,
    ],
    { stderr: "pipe" },
  );
  if (r.timedOut) return { ok: false, error: "git show timed out" };
  if (r.spawnFailed) return { ok: false, error: "git show failed to spawn" };
  if (r.code !== 0)
    return {
      ok: false,
      error: r.stderrTail.trim() || `git show exited ${r.code}`,
    };
  return { ok: true, lines: measureChangeZ(r.stdout, rules).changedLines };
}

interface IssueMeta {
  size: string | null;
  workType: string | null;
}

interface FailedSample {
  pr: number;
  sha: string;
  error: string;
}

interface EnrichResult {
  meta: Map<string, IssueMeta>;
  enriched: number;
  missing: number;
  failed: number;
  skipped: number;
  warnings: string[];
}

export interface SizeDistributionDeps {
  root?: string;
  policy?: PrPolicy;
  link?: { keys: IssueKeys; repository: string | null };
  openTracker?: (root: string, signal: AbortSignal) => Tracker;
  out?: (line: string) => void;
  err?: (line: string) => void;
}

function linkConfig(root: string): {
  keys: IssueKeys;
  repository: string | null;
} {
  try {
    const config = trackerConfigFrom(readConfig());
    const keys = issueKeysOf(config);
    if (keys === null) return { keys: numberKeys(null), repository: null };
    let repository: string | null = null;
    if (keys.sharesPullRequestNumbers) {
      try {
        repository = slug(
          homeRepo(config.github.repository, () => remoteUrl(root)),
        );
      } catch (error) {
        swallow(
          error,
          "qualified repo links stay unmatched without a home repo",
        );
      }
    }
    return { keys, repository };
  } catch (error) {
    swallow(
      error,
      "falling back to GitHub issue key shape when tracker config is absent",
    );
    return { keys: numberKeys(null), repository: null };
  }
}

async function resolveWorkType(issue: Issue): Promise<string | null> {
  try {
    const { workTypes, titleConvention } = typeSettings();
    const verdict = await deriveType(
      {
        type: issue.type ?? null,
        labels: issue.labels,
        title: issue.title,
        nativeType: issue.nativeType ?? null,
      },
      workTypes,
      titleConvention,
    );
    return verdict.type === "unknown" ? null : verdict.type;
  } catch (error) {
    swallow(error, "leaving work type unknown when deriveType cannot run");
    return issue.type ?? null;
  }
}

/** Read one issue into `result`; `false` when the tracker cannot be read any further. */
async function enrichOne(
  tracker: Tracker,
  key: string,
  signal: AbortSignal,
  result: EnrichResult,
): Promise<boolean> {
  let issue: Issue | null;
  try {
    issue = await tracker.getIssue(key, signal);
  } catch (error) {
    result.failed += 1;
    const ended = isUnavailable(error) || signal.aborted;
    result.warnings.push(
      ended
        ? `tracker transport unavailable while reading ${key} (${errorText(error)}); remaining issues left as unsized/unknown`
        : `could not read issue ${key} (${errorText(error)}); left as unsized/unknown`,
    );
    return !ended;
  }
  if (issue === null) {
    result.missing += 1;
    return true;
  }
  const size = typeof issue.size === "string" ? issue.size.trim() : "";
  const workType = await resolveWorkType(issue);
  result.meta.set(key, { size: size === "" ? null : size, workType });
  result.enriched += 1;
  return true;
}

async function enrichIssues(
  root: string,
  wanted: readonly string[],
  opts: Options,
  deps: SizeDistributionDeps,
): Promise<EnrichResult> {
  const result: EnrichResult = {
    meta: new Map(),
    enriched: 0,
    missing: 0,
    failed: 0,
    skipped: 0,
    warnings: [],
  };
  if (!opts.enrich || wanted.length === 0) return result;
  const controller = new AbortController();
  const deadlineAt = currentMs() + opts.timeoutSec * 1000;
  const timer = setTimeout(
    () => controller.abort(new Error("timeout")),
    opts.timeoutSec * 1000,
  );
  let tracker: Tracker;
  try {
    tracker = deps.openTracker
      ? deps.openTracker(root, controller.signal)
      : openTracker(undefined, root, controller.signal);
  } catch (error) {
    clearTimeout(timer);
    result.skipped = wanted.length;
    result.warnings.push(
      `tracker could not be opened (${errorText(error)}); ${wanted.length} linked issue(s) left as unsized/unknown`,
    );
    return result;
  }
  try {
    for (const [index, key] of wanted.entries()) {
      const left = wanted.length - index;
      const stop =
        index >= opts.maxLookups
          ? `lookup cap (${opts.maxLookups})`
          : controller.signal.aborted || currentMs() >= deadlineAt
            ? `enrichment deadline (${opts.timeoutSec}s)`
            : null;
      if (stop !== null) {
        result.skipped += left;
        result.warnings.push(
          `${stop} reached; ${left} linked issue(s) left as unsized/unknown`,
        );
        break;
      }
      if (!(await enrichOne(tracker, key, controller.signal, result))) {
        result.skipped += left - 1;
        break;
      }
    }
  } finally {
    clearTimeout(timer);
  }
  return result;
}

async function collectSamples(
  root: string,
  commits: readonly Commit[],
  linksByPr: ReadonlyMap<number, string[]>,
  meta: ReadonlyMap<string, IssueMeta>,
  rules: readonly UncountedRule[],
): Promise<{ samples: MergedSample[]; failedSamples: FailedSample[] }> {
  const samples: MergedSample[] = [];
  const failedSamples: FailedSample[] = [];
  for (const c of commits) {
    const measured = await authoredLines(root, c.sha, rules);
    if (!measured.ok) {
      failedSamples.push({ pr: c.pr, sha: c.sha, error: measured.error });
      continue;
    }
    const keys = linksByPr.get(c.pr) ?? [];
    const selected = selectIssueMeta(keys, meta);
    samples.push({
      pr: c.pr,
      lines: measured.lines,
      issueSize: selected.size,
      workType: selected.workType,
      ...(selected.multiIssue ? { multiIssue: true } : {}),
    });
  }
  return { samples, failedSamples };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface ReportPayload {
  ref: string;
  source: "git-subject-heuristic";
  scannedCommits: number;
  truncated: boolean;
  report: ReturnType<typeof summarize>;
  ranges: ReturnType<typeof rangesFrom>;
  rangesUsable: boolean;
  rangesNote: string | null;
  failedSamples: FailedSample[];
  coverage: {
    measured: number;
    failed: number;
    linked: number;
    enriched: number;
    sized: number;
    missingIssues: number;
    failedIssues: number;
    skippedIssues: number;
  };
  warnings: string[];
}

function printReport(
  payload: ReportPayload,
  json: boolean,
  out: (line: string) => void,
  err: (line: string) => void,
): void {
  if (json) {
    out(
      formatJson({
        schema: "merge-size-distribution/v1",
        ref: payload.ref,
        source: payload.source,
        scannedCommits: payload.scannedCommits,
        truncated: payload.truncated,
        ...payload.report,
        ranges: payload.rangesUsable ? payload.ranges : [],
        rangesUsable: payload.rangesUsable,
        rangesNote: payload.rangesNote,
        coverage: payload.coverage,
        failedSamples: payload.failedSamples,
        ...(payload.warnings.length === 0
          ? {}
          : { warnings: payload.warnings }),
      }),
    );
    return;
  }
  for (const w of payload.warnings) err(`warning: ${w}`);
  out(formatDistribution(payload.report));
  out(
    `\nRef: ${payload.ref} · Source: ${payload.source} (offline subject matching; incomplete compared to forge PR records)`,
  );
  out(
    `Coverage: ${payload.coverage.measured} measured, ${payload.coverage.failed} failed, ${payload.coverage.linked} linked, ${payload.coverage.enriched} enriched, ${payload.coverage.sized} sized${payload.truncated ? " (truncated by --limit)" : ""}`,
  );
  if (payload.rangesUsable) {
    out("");
    out(
      payload.rangesNote === null
        ? "Suggested pull_requests.size_ranges:"
        : `Suggested pull_requests.size_ranges (${payload.rangesNote}):`,
    );
    out(formatRangesYaml(payload.ranges));
  } else {
    out("");
    out(
      `Suggested pull_requests.size_ranges suppressed: ${payload.rangesNote ?? "no sized issue evidence"}.`,
    );
  }
  if (payload.report.budget === null)
    out(
      `\nNo budget given: pass --budget <n> to print the share over it (the starting value is about 500 authored changed lines).`,
    );
}

/** The issues each pull request links, and every linked issue once, sorted. */
function linkedIssues(
  commits: readonly Commit[],
  issueLink: PrPolicy["issueLink"],
  linking: ReturnType<typeof linkConfig>,
): { linksByPr: Map<number, string[]>; wanted: string[] } {
  const linksByPr = new Map<number, string[]>();
  const wanted = new Set<string>();
  for (const c of commits) {
    const keys = issueKeysIn(c.body, { issueLink, ...linking });
    linksByPr.set(c.pr, keys);
    for (const k of keys) wanted.add(k);
  }
  return { linksByPr, wanted: [...wanted].sort() };
}

/** What limits the suggested ranges, or `null` when every measured pull request is sized. */
function rangesNoteOf(
  enrich: boolean,
  sized: number,
  measured: number,
): string | null {
  if (!enrich) return "enrichment disabled (--no-enrich)";
  if (sized === 0)
    return "no merged pull request had usable issue-size metadata";
  return sized < measured
    ? `partial estimate: ${sized} of ${measured} measured PRs sized`
    : null;
}

export async function sizeDistributionMain(
  argv: string[],
  deps: SizeDistributionDeps = {},
): Promise<number> {
  const out = deps.out ?? console.log;
  const err = deps.err ?? console.error;
  const parsed = parse(argv);
  if (typeof parsed === "string") {
    err(parsed);
    return 2;
  }
  const root = deps.root ?? consumerRoot();
  const warnings: string[] = [];
  let policy: PrPolicy;
  let resolvedRef: ResolvedRef;
  let history: CommitHistory;
  let rules: UncountedRule[];
  try {
    policy = deps.policy ?? prPolicy();
    resolvedRef = await resolveIntegrationRef(root, parsed.ref);
    if (resolvedRef.warning !== null) warnings.push(resolvedRef.warning);
    history = await mergedCommits(root, resolvedRef.sha, parsed);
    if (history.truncated)
      warnings.push(
        `matched pull-request list was truncated at --limit ${parsed.limit} (${history.scannedCommits} commits scanned)`,
      );
    rules = await readCommitUncountedRules(
      root,
      resolvedRef.sha,
      resolvedRef.ref,
      warnings,
    );
  } catch (e) {
    err(errorText(e));
    return 1;
  }
  const { linksByPr, wanted } = linkedIssues(
    history.commits,
    policy.issueLink,
    deps.link ?? linkConfig(root),
  );
  const enriched = await enrichIssues(root, wanted, parsed, deps);
  warnings.push(...enriched.warnings);
  const { samples, failedSamples } = await collectSamples(
    root,
    history.commits,
    linksByPr,
    enriched.meta,
    rules,
  );
  if (failedSamples.length > 0)
    warnings.push(
      `${failedSamples.length} pull request(s) could not be measured and were omitted from the distribution`,
    );
  if (history.commits.length > 0 && samples.length === 0) {
    err(
      `all ${failedSamples.length} matched pull request(s) failed to measure; no distribution produced`,
    );
    return 1;
  }
  const sizedCount = samples.filter((s) => s.issueSize !== null).length;
  const linkedCount = samples.filter(
    (s) => (linksByPr.get(s.pr)?.length ?? 0) > 0,
  ).length;
  const ranges = rangesFrom(samples);
  const rangesUsable = parsed.enrich && sizedCount > 0 && ranges.length > 0;
  const rangesNote = rangesNoteOf(parsed.enrich, sizedCount, samples.length);
  printReport(
    {
      ref: resolvedRef.ref,
      source: "git-subject-heuristic",
      scannedCommits: history.scannedCommits,
      truncated: history.truncated,
      report: summarize(samples, parsed.budget ?? policy.sizeBudget),
      ranges,
      rangesUsable,
      rangesNote,
      failedSamples,
      coverage: {
        measured: samples.length,
        failed: failedSamples.length,
        linked: linkedCount,
        enriched: enriched.enriched,
        sized: sizedCount,
        missingIssues: enriched.missing,
        failedIssues: enriched.failed,
        skippedIssues: enriched.skipped,
      },
      warnings,
    },
    parsed.json,
    out,
    err,
  );
  return 0;
}

if (import.meta.main)
  runEntry(() => sizeDistributionMain(process.argv.slice(2)));
