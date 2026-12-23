#!/usr/bin/env bun
/**
 * Print the authored size of a window of merged pull requests, grouped by
 * the linked issue's size and kind of work, and the share over a budget,
 * so a repository can choose `pull_requests.size_budget` and
 * `pull_requests.size_ranges` from its own merged history.
 *
 * Usage:
 *     jig skill do-item size-distribution [--days <n> | --since <date>
 *                          [--until <date>] | --all] [--limit <n>]
 *                          [--budget <n>] [--no-enrich] [--json]
 *
 * Merged pull requests are the first-parent merge or squash commits whose
 * subject ends with `(#n)`. Their authored size is measured as the size
 * budget counts it (`measureChange`), leaving out declared derived paths,
 * lockfiles and vendored paths. The issue is the one a closing keyword in
 * the commit body names; with forge access its size and type are read from
 * the tracker (`gh issue view`), else it is grouped as unsized/unknown.
 *
 * Exit codes: 0 printed; 1 git or the history could not be read; 2 usage.
 */
import { formatJson } from "../../../../../plugin/shared/json-out.ts";
import { JigError, swallow } from "../../../../../plugin/shared/errors.ts";
import {
  parseArgs,
  runEntry,
} from "../../../../../plugin/shared/pickup/cli.ts";
import { isRecord } from "../../../../../plugin/shared/guards.ts";
import {
  readConfig,
  consumerRoot,
} from "../../../../../plugin/shared/consumer.ts";
import {
  type PrPolicy,
  prPolicy,
} from "../../../../../plugin/shared/drive/pr-policy.ts";
import { ghCall, git } from "../../../../../plugin/shared/drive/proc.ts";
import { measureChange, uncountedRules } from "./lib/change-size.ts";
import {
  formatDistribution,
  formatRangesYaml,
  issueNumbersIn,
  rangesFrom,
  sizeFromLabels,
  summarize,
  workTypeFrom,
  type MergedSample,
} from "./lib/size-distribution.ts";

const USAGE =
  "usage: jig skill do-item size-distribution [--days <n> | --since <date> [--until <date>] | --all] [--limit <n>] [--budget <n>] [--no-enrich] [--json]";

const DEFAULT_DAYS = 90;
const DEFAULT_LIMIT = 200;

interface Options {
  json: boolean;
  enrich: boolean;
  all: boolean;
  days: number;
  since: string | null;
  until: string | null;
  limit: number;
  budget: number | null;
}

function parse(argv: string[]): Options | string {
  const parsed = parseArgs(argv, {
    flags: ["json", "all", "no-enrich"],
    values: ["days", "since", "until", "limit", "budget"],
    noPositional: true,
    usage: USAGE,
  });
  if (!parsed.ok) return parsed.message;
  const values = parsed.args.values;
  const number = (name: string, min: number): number | string | null => {
    const raw = values.get(name);
    if (raw === undefined) return null;
    if (!/^\d+$/.test(raw) || Number(raw) < min)
      return `${USAGE}\n--${name} must be a whole number of ${min} or more`;
    return Number(raw);
  };
  const days = number("days", 1);
  if (typeof days === "string") return days;
  const limit = number("limit", 1);
  if (typeof limit === "string") return limit;
  const budget = number("budget", 1);
  if (typeof budget === "string") return budget;
  return {
    json: parsed.args.flags.has("json"),
    all: parsed.args.flags.has("all"),
    enrich: !parsed.args.flags.has("no-enrich"),
    days: days ?? DEFAULT_DAYS,
    since: values.get("since") ?? null,
    until: values.get("until") ?? null,
    limit: limit ?? DEFAULT_LIMIT,
    budget,
  };
}

interface Commit {
  sha: string;
  pr: number;
  body: string;
}

const PR_SUBJECT = /^(.*)\(#(\d+)\)\s*$/;

async function mergedCommits(root: string, opts: Options): Promise<Commit[]> {
  const args = [
    "-C",
    root,
    "log",
    "--first-parent",
    `--max-count=${opts.limit}`,
    "--format=%H%x1f%cI%x1f%s%x1f%b%x1e",
  ];
  if (!opts.all) {
    if (opts.since !== null) args.push(`--since=${opts.since}`);
    else args.push(`--since=${opts.days} days ago`);
  }
  if (opts.until !== null) args.push(`--until=${opts.until}`);
  const r = await git(args, { stderr: "pipe" });
  if (r.code !== 0)
    throw new JigError(
      "size-distribution-failed",
      `git log failed${r.stderrTail.trim() === "" ? "" : `: ${r.stderrTail.trim()}`}`,
    );
  const seen = new Set<number>();
  const commits: Commit[] = [];
  for (const block of r.stdout.split("\x1e")) {
    const found = commitOf(block);
    if (found === null || seen.has(found.pr)) continue;
    seen.add(found.pr);
    commits.push(found);
  }
  return commits;
}

function commitOf(block: string): Commit | null {
  const trimmed = block.trim();
  if (trimmed === "") return null;
  const [sha, , subject, body = ""] = trimmed.split("\x1f");
  if (sha === undefined || subject === undefined) return null;
  const match = PR_SUBJECT.exec(subject.trim());
  if (match === null) return null;
  const pr = Number(match[2]);
  return Number.isSafeInteger(pr) ? { sha, pr, body } : null;
}

async function authoredLines(root: string, sha: string): Promise<number> {
  const r = await git(
    ["-C", root, "show", "--numstat", "--find-renames", "--format=", sha],
    { stderr: "pipe" },
  );
  if (r.code !== 0) return 0;
  return measureChange(r.stdout, uncountedRules(root)).changedLines;
}

interface IssueMeta {
  size: string | null;
  workType: string | null;
}

async function issueMeta(
  root: string,
  issueNumber: number,
  types: Readonly<Record<string, readonly string[]>> | null,
): Promise<IssueMeta | null> {
  const r = await ghCall(
    ["issue", "view", String(issueNumber), "--json", "labels"],
    { cwd: root, stderr: "pipe" },
  );
  if (r.code !== 0) return null;
  try {
    const data: unknown = JSON.parse(r.stdout);
    if (data === null || typeof data !== "object") return null;
    const labels = (data as { labels?: unknown }).labels;
    if (!Array.isArray(labels)) return null;
    const names = labels.flatMap((l) =>
      l !== null &&
      typeof l === "object" &&
      typeof (l as { name?: unknown }).name === "string"
        ? [(l as { name: string }).name]
        : [],
    );
    return {
      size: sizeFromLabels(names),
      workType: workTypeFrom(names, null, types),
    };
  } catch (error) {
    swallow(error, "an unreadable issue listing leaves the issue unsized");
    return null;
  }
}

function configuredTypes(): Readonly<Record<string, readonly string[]>> | null {
  const issueTracker = readConfig().issue_tracker;
  if (!isRecord(issueTracker)) return null;
  return isRecord(issueTracker.types)
    ? (issueTracker.types as Record<string, readonly string[]>)
    : null;
}

async function readIssueMeta(
  root: string,
  wanted: readonly number[],
  types: Readonly<Record<string, readonly string[]>> | null,
): Promise<{ meta: Map<number, IssueMeta>; warning: string | null }> {
  const meta = new Map<number, IssueMeta>();
  for (const issue of wanted) {
    const found = await issueMeta(root, issue, types);
    if (found === null)
      return {
        meta,
        warning: `could not read issue #${issue} from the tracker; issue sizes and work types are only known from the commit body`,
      };
    meta.set(issue, found);
  }
  return { meta, warning: null };
}

async function enrich(
  root: string,
  commits: readonly Commit[],
  opts: Options,
): Promise<{
  meta: Map<number, IssueMeta>;
  warning: string | null;
}> {
  if (!opts.enrich) return { meta: new Map(), warning: null };
  const wanted = new Set<number>();
  for (const c of commits)
    for (const issue of issueNumbersIn(c.body)) wanted.add(issue);
  if (wanted.size === 0) return { meta: new Map(), warning: null };
  return readIssueMeta(
    root,
    [...wanted].sort((a, b) => a - b),
    configuredTypes(),
  );
}

async function collectSamples(
  root: string,
  commits: readonly Commit[],
  meta: ReadonlyMap<number, IssueMeta>,
): Promise<MergedSample[]> {
  const samples: MergedSample[] = [];
  for (const c of commits) {
    const lines = await authoredLines(root, c.sha);
    let size: string | null = null;
    let workType: string | null = null;
    for (const n of issueNumbersIn(c.body)) {
      const m = meta.get(n);
      if (m === undefined) continue;
      size = size ?? m.size;
      workType = workType ?? m.workType;
    }
    samples.push({ pr: c.pr, lines, issueSize: size, workType });
  }
  return samples;
}

function printReport(
  report: ReturnType<typeof summarize>,
  ranges: ReturnType<typeof rangesFrom>,
  warning: string | null,
  json: boolean,
  budget: number | null,
): void {
  if (json) {
    console.log(
      formatJson({
        schema: "merge-size-distribution/v1",
        ...report,
        ranges,
        ...(warning === null ? {} : { warning }),
      }),
    );
    return;
  }
  if (warning !== null) console.error(`warning: ${warning}`);
  console.log(formatDistribution(report));
  console.log("");
  console.log("Suggested pull_requests.size_ranges:");
  console.log(formatRangesYaml(ranges));
  if (budget === null)
    console.log(
      `\nNo budget given: pass --budget <n> to print the share over it (the starting value is about 500 authored changed lines).`,
    );
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function sizeDistributionMain(argv: string[]): Promise<number> {
  const parsed = parse(argv);
  if (typeof parsed === "string") {
    console.error(parsed);
    return 2;
  }
  const root = consumerRoot();
  let policy: PrPolicy;
  let commits: Commit[];
  try {
    policy = prPolicy();
    commits = await mergedCommits(root, parsed);
  } catch (e) {
    console.error(errorText(e));
    return 1;
  }
  const { meta, warning } = await enrich(root, commits, parsed);
  const samples = await collectSamples(root, commits, meta);
  const report = summarize(samples, parsed.budget ?? policy.sizeBudget);
  printReport(report, rangesFrom(samples), warning, parsed.json, report.budget);
  return 0;
}

if (import.meta.main)
  runEntry(() => sizeDistributionMain(process.argv.slice(2)));
