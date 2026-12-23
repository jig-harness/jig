#!/usr/bin/env bun
/**
 * growth-replay.ts — the distribution of change growth over a window of past
 * drives, with denominators and coverage, and how growth relates to rounds
 * spent and to post-merge repair.
 *
 * A replay over merged pull requests in a window: for each, the growth of the
 * head against the head at which the pull request became ready for review
 * (`readyBaselineHead`), the bot-reviewed heads spent (rounds), and whether a
 * later merged revert in the window names it (post-merge repair). Thresholds
 * are read from the repository configuration and printed first. A park on
 * growth alone is future until this result is read: this command only reports.
 *
 * Usage:
 *   growth-replay.ts [--days N] [--until YYYY-MM-DD] [--limit N] [--json]
 *
 * Exit codes:
 *   0  the replay printed
 *   1  the window, settings or listing could not be read
 *   2  usage error
 */
import { formatJson } from "../../../../../plugin/shared/json-out.ts";
import {
  fail,
  positiveIntArg,
  runMain,
  writeCliStdout,
} from "../../../../../plugin/shared/drive/cli.ts";
import {
  git,
  gitIdentityEnv,
} from "../../../../../plugin/shared/drive/proc.ts";
import { calendarDate, mergedPrs } from "./defect-escape.ts";
import { readTimeline } from "./lib/pr-timeline.ts";
import {
  aggregateGrowthReplay,
  type GrowthReplayRecord,
  renderGrowthReplay,
  withThresholds,
} from "./lib/status/growth-replay.ts";
import {
  type GrowthCommit,
  type GrowthSettings,
  growthBetween,
  growthSignal,
  measureTree,
  readyBaselineHead,
} from "./lib/status/growth.ts";
import { growthSettings } from "./lib/status/growth-config.ts";
import { initiatingBotReviews } from "./lib/metrics.ts";
import {
  type PrSample,
  type Repo,
  resolveRepo,
  samplePr,
} from "./lib/sample.ts";
import {
  currentMs,
  isoFromMs,
  parseMs,
} from "../../../../../plugin/shared/time.ts";

const DAY_MS = 86_400_000;
const DEFAULT_DAYS = 7;
const DEFAULT_LIMIT = 300;
const USAGE = [
  "usage: growth-replay.ts [--days N] [--until YYYY-MM-DD] [--limit N] [--json]",
] as const;

export interface GrowthReplayOptions {
  days: number;
  until: string;
  limit: number;
  json: boolean;
}

export interface GrowthReplayDeps {
  nowMs(): number;
  listMergedPrs(
    since: string,
    untilInclusive: string,
    limit: number,
  ): Promise<Array<{ number: number; title: string; mergedAt: string }>>;
  samplePr(pr: number, asOf: string | undefined): Promise<PrSample>;
  timeline(pr: string): Promise<unknown[] | null>;
  numstat(baseRefName: string, head: string): Promise<string | null>;
  settings(): GrowthSettings | null;
  note(msg: string): void;
}

function isoDate(ms: number): string {
  return isoFromMs(ms).slice(0, 10);
}

function mentions(title: string, pr: number): boolean {
  return /^Revert\b/i.test(title) && new RegExp(`#${pr}\\b`).test(title);
}

/**
 * Runs the replay over `opts` with injected reads, so a test pins the real
 * composition (window arithmetic, sampling, growth measurement, distribution)
 * without the network or git.
 */
export async function runGrowthReplay(
  opts: GrowthReplayOptions,
  deps: GrowthReplayDeps,
): Promise<
  | { ok: true; summary: ReturnType<typeof withThresholds> }
  | { ok: false; reason: string }
> {
  const settings = deps.settings();
  if (settings === null)
    return { ok: false, reason: "growth settings are invalid" };
  const nowMs = deps.nowMs();
  const untilMs = parseMs(`${opts.until}T00:00:00Z`);
  if (!Number.isFinite(untilMs))
    return { ok: false, reason: "unreadable --until" };
  const sinceMs = untilMs - opts.days * DAY_MS;
  const asOf = untilMs <= nowMs ? isoFromMs(untilMs) : undefined;
  let listed: Array<{ number: number; title: string; mergedAt: string }>;
  try {
    listed = await deps.listMergedPrs(
      isoDate(sinceMs),
      isoDate(untilMs - DAY_MS),
      opts.limit + 1,
    );
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  const capped = listed.length > opts.limit;
  const prs = listed.slice(0, opts.limit);
  const records: GrowthReplayRecord[] = [];
  for (const pr of prs) {
    deps.note(`growth-replay: #${pr.number}`);
    let measured = false;
    let grownLines = 0;
    let testLines = 0;
    let grownFiles = 0;
    let rounds = 0;
    let signalRaised = false;
    try {
      const sample = await deps.samplePr(pr.number, asOf);
      rounds = initiatingBotReviews(sample.reviews).length;
      const events = (await deps.timeline(String(pr.number))) ?? [];
      const commits: GrowthCommit[] = sample.commits.map((c) => ({
        oid: c.oid,
        committedDate: c.committedDate,
      }));
      const baseline = readyBaselineHead({
        createdAt: sample.createdAt === "" ? null : sample.createdAt,
        events,
        commits,
      });
      if (
        baseline.head !== null &&
        sample.baseRefName !== "" &&
        sample.headRefOid !== ""
      ) {
        const baseNumstat = await deps.numstat(
          sample.baseRefName,
          baseline.head,
        );
        const headNumstat = await deps.numstat(
          sample.baseRefName,
          sample.headRefOid,
        );
        if (baseNumstat !== null && headNumstat !== null) {
          const figures = growthBetween(
            measureTree(baseNumstat),
            measureTree(headNumstat),
          );
          const signal = growthSignal(figures, rounds, settings);
          measured = true;
          grownLines = signal.grownLines;
          testLines = signal.testLines;
          grownFiles = signal.grownFiles;
          signalRaised = signal.due;
        }
      }
    } catch (error) {
      deps.note(
        `growth-replay: #${pr.number} unreadable (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    const later = prs.filter(
      (other) =>
        other.number !== pr.number &&
        parseMs(other.mergedAt) > parseMs(pr.mergedAt),
    );
    const postMergeRepair =
      later.length === 0
        ? null
        : later.some((other) => mentions(other.title, pr.number));
    records.push({
      pr: pr.number,
      measured,
      grownLines,
      testLines,
      grownFiles,
      rounds,
      signalRaised,
      postMergeRepair,
    });
  }
  const summary = withThresholds(aggregateGrowthReplay(records), settings);
  if (capped)
    deps.note(
      `growth-replay: window holds more than --limit ${opts.limit}; oldest not sampled`,
    );
  return { ok: true, summary };
}

function realDeps(): GrowthReplayDeps {
  let repo: Repo | null = null;
  return {
    nowMs: () => currentMs(),
    listMergedPrs: (since, untilInclusive, limit) =>
      mergedPrs(since, untilInclusive, limit),
    samplePr: async (pr, asOf) => {
      repo ??= await resolveRepo();
      return samplePr(pr, repo, asOf === undefined ? {} : { asOf });
    },
    timeline: async (pr) => {
      const read = await readTimeline(pr);
      return read.ok ? read.value : null;
    },
    numstat: async (baseRefName, head) => {
      for (const base of [`origin/${baseRefName}`, baseRefName]) {
        const res = await git(["diff", "--numstat", `${base}...${head}`], {
          env: gitIdentityEnv(),
        });
        if (res.code === 0) return res.stdout;
      }
      return null;
    },
    settings: () => {
      const read = growthSettings();
      if (!read.ok) {
        fail(1, `growth-replay: ${read.failure.reason}`);
      }
      return read.value;
    },
    note: (msg) => process.stderr.write(`${msg}\n`),
  };
}

export async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  let days = DEFAULT_DAYS;
  let until = "";
  let limit = DEFAULT_LIMIT;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--days") {
      days = positiveIntArg("--days", argv[++i], 3650, USAGE);
    } else if (arg === "--limit") {
      limit = positiveIntArg("--limit", argv[++i], 5000, USAGE);
    } else if (arg === "--until") {
      const raw = argv[++i];
      const date = raw === undefined ? null : calendarDate(raw);
      if (date === null) fail(2, "--until takes YYYY-MM-DD", ...USAGE);
      until = date;
    } else if (arg === "--json") {
      json = true;
    } else {
      fail(2, `growth-replay: unknown argument '${arg ?? ""}'`, ...USAGE);
    }
  }
  if (until === "") {
    until = isoFromMs(currentMs() + DAY_MS).slice(0, 10);
  }
  const result = await runGrowthReplay(
    { days, until, limit, json },
    realDeps(),
  );
  if (!result.ok) {
    fail(1, `growth-replay: ${result.reason}`);
  }
  if (json) {
    writeCliStdout(`${formatJson(result.summary)}\n`);
  } else {
    writeCliStdout(renderGrowthReplay(result.summary));
  }
  return 0;
}

if (import.meta.main) runMain("growth-replay", main);
