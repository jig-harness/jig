/**
 * Read this round's growth advisory and each-round size-budget recheck for
 * `drive-status.ts`.
 *
 * Growth measurement (`growth`, `growthEscalationDue`) is advisory and
 * best-effort: missing local objects, unreadable timelines, truncated commit
 * history, or an expired gate budget leave the growth fields `null` without
 * altering the exit code.
 *
 * Size-budget measurement (`sizeBudget`) is kept independent of the Ready
 * baseline so a malformed or missing Ready event never suppresses the
 * opening-to-current budget check. Every subprocess and forge call is bounded
 * by `helperTimeoutSec` and the gate's remaining `budgetLeftSec`.
 */
import {
  ghCall,
  git,
  gitCallTimeoutSeconds,
  gitIdentityEnv,
} from "../../../../../../../plugin/shared/drive/proc.ts";
import { parseMs } from "../../../../../../../plugin/shared/time.ts";
import { readTimeline } from "../pr-timeline.ts";
import { latestSizeBudgetAck } from "../state/budget-decision.ts";
import { readDriveStateSnapshot } from "../state/client.ts";
import {
  type GrowthCommit,
  growthBetween,
  growthPayload,
  growthSignal,
  measureTree,
  openingBaselineHead,
  readyBaselineHead,
  type SizeBudgetAck,
  sizeBudgetConvergenceBlock,
  sizeBudgetStatus,
  type SizeBudgetStatus,
  type TreeStats,
} from "./growth.ts";
import { growthSettings, sizeBudgetSetting } from "./growth-config.ts";

const COMMIT_LOG_CAP = 200;

interface GrowthAdvisory {
  growth: Record<string, unknown> | null;
  due: boolean | null;
  sizeBudget: SizeBudgetStatus | null;
  /** Why a measurement could not be made, for a stderr note only. */
  note: string | null;
}

const EMPTY: GrowthAdvisory = {
  growth: null,
  due: null,
  sizeBudget: null,
  note: null,
};

export interface GrowthFields {
  growth: Record<string, unknown> | null;
  growthEscalationDue: boolean | null;
  sizeBudget: SizeBudgetStatus | null;
}

export const NO_GROWTH_FIELDS: GrowthFields = {
  growth: null,
  growthEscalationDue: null,
  sizeBudget: null,
};

interface GrowthStatusInput {
  pr: string;
  owner: string;
  repo: string;
  head: string;
  baseHead: string;
  baseRefName: string;
  isDraft: boolean | null;
  createdAt: string;
  roundTask: string;
  driveStateScript: string;
  helperTimeoutSec: number;
  budgetLeftSec?: (() => number | undefined) | undefined;
}

function parseCommitLog(stdout: string): GrowthCommit[] {
  return stdout.split("\n").flatMap((line) => {
    const [oid, date] = line.split("\t");
    return oid === undefined || date === undefined || oid === "" || date === ""
      ? []
      : [{ oid, committedDate: date }];
  });
}

function totalLines(tree: TreeStats): number {
  return (
    tree.other.reduce((sum, f) => sum + f.lines, 0) +
    tree.test.reduce((sum, f) => sum + f.lines, 0)
  );
}

function callTimeoutSec(
  configuredSec: number,
  helperTimeoutSec: number,
  budgetLeftSec?: () => number | undefined,
): number {
  let limit = Math.min(configuredSec, helperTimeoutSec);
  if (budgetLeftSec !== undefined) {
    const left = budgetLeftSec();
    if (left !== undefined) {
      if (left <= 0) return 0;
      limit = Math.min(limit, Math.ceil(left));
    }
  }
  return Math.max(1, limit);
}

async function numstat(
  root: string,
  base: string,
  head: string,
  env: Record<string, string | undefined>,
  timeoutSec: number,
): Promise<TreeStats | null> {
  if (timeoutSec <= 0) return null;
  const res = await git(["diff", "--numstat", `${base}...${head}`], {
    cwd: root,
    env,
    timeoutSec,
  });
  return res.code === 0 ? measureTree(res.stdout) : null;
}

async function readCommitHistory(
  root: string,
  base: string,
  head: string,
  env: Record<string, string | undefined>,
  timeoutSec: number,
): Promise<{ commits: GrowthCommit[]; truncated: boolean } | null> {
  if (timeoutSec <= 0) return null;
  const log = await git(
    [
      "log",
      "--format=%H%x09%cI",
      "--first-parent",
      "--reverse",
      "-n",
      String(COMMIT_LOG_CAP + 1),
      `${base}..${head}`,
    ],
    { cwd: root, env, timeoutSec },
  );
  if (log.code !== 0) return null;
  const all = parseCommitLog(log.stdout);
  return {
    commits: all.slice(0, COMMIT_LOG_CAP),
    truncated: all.length > COMMIT_LOG_CAP,
  };
}

async function resolveCreatedAt(
  input: GrowthStatusInput,
  timeoutSec: number,
): Promise<string | null> {
  if (input.createdAt !== "" && Number.isFinite(parseMs(input.createdAt))) {
    return input.createdAt;
  }
  if (timeoutSec <= 0 || input.owner === "" || input.repo === "") return null;
  const created = await ghCall(
    [
      "api",
      `repos/${input.owner}/${input.repo}/pulls/${input.pr}`,
      "--jq",
      ".created_at",
    ],
    { timeoutSec },
  );
  if (created.code !== 0) return null;
  const text = created.stdout.trim();
  return text !== "" && Number.isFinite(parseMs(text)) ? text : null;
}

function baseRefOf(input: Pick<GrowthStatusInput, "baseHead" | "baseRefName">) {
  if (input.baseHead !== "") return input.baseHead;
  return input.baseRefName !== "" ? `origin/${input.baseRefName}` : "";
}

async function hasLocalCommit(
  root: string,
  head: string,
  env: Record<string, string | undefined>,
  timeoutSec: number,
): Promise<boolean> {
  if (timeoutSec <= 0) return false;
  const check = await git(["cat-file", "-e", `${head}^{commit}`], {
    cwd: root,
    env,
    timeoutSec,
  });
  return check.code === 0;
}

async function measureBudgetStatus(params: {
  budget: number;
  root: string;
  base: string;
  head: string;
  headTree: TreeStats;
  createdAt: string | null;
  events: readonly unknown[] | null;
  commits: readonly GrowthCommit[];
  commitsTruncated: boolean;
  cachedBaseline?: { head: string; tree: TreeStats } | null;
  ack: SizeBudgetAck | null;
  env: Record<string, string | undefined>;
  gitTimeout: () => number;
}): Promise<SizeBudgetStatus> {
  const openingHead = openingBaselineHead({
    createdAt: params.createdAt,
    events: params.events,
    commits: params.commits,
    commitsTruncated: params.commitsTruncated,
  });
  let openingLines: number | null = null;
  if (openingHead !== null) {
    if (params.cachedBaseline?.head === openingHead) {
      openingLines = totalLines(params.cachedBaseline.tree);
    } else {
      const openingTree = await numstat(
        params.root,
        params.base,
        openingHead,
        params.env,
        params.gitTimeout(),
      );
      openingLines = openingTree === null ? null : totalLines(openingTree);
    }
  }
  return sizeBudgetStatus(
    params.budget,
    openingLines,
    totalLines(params.headTree),
    { head: params.head, ack: params.ack },
  ) as SizeBudgetStatus;
}

function hasReadyEvent(events: readonly unknown[] | null): boolean {
  return (
    events?.some(
      (e) =>
        typeof e === "object" &&
        e !== null &&
        (e as { event?: unknown }).event === "ready_for_review",
    ) ?? false
  );
}

async function computeReadyGrowth(params: {
  input: GrowthStatusInput;
  root: string;
  base: string;
  headTree: TreeStats;
  createdAt: string | null;
  events: readonly unknown[] | null;
  commits: readonly GrowthCommit[];
  commitsTruncated: boolean;
  rounds: { rounds: number; readyMarkedRound: number } | null;
  env: Record<string, string | undefined>;
  gitTimeout: () => number;
}): Promise<{
  growth: Record<string, unknown> | null;
  due: boolean | null;
  cachedBaseline: { head: string; tree: TreeStats } | null;
}> {
  const baseline = readyBaselineHead({
    createdAt: params.createdAt,
    events: params.events,
    commits: params.commits,
    isDraft: params.input.isDraft,
    commitsTruncated: params.commitsTruncated,
  });
  if (baseline.head === null) {
    return { growth: null, due: null, cachedBaseline: null };
  }
  const baselineTree = await numstat(
    params.root,
    params.base,
    baseline.head,
    params.env,
    params.gitTimeout(),
  );
  if (baselineTree === null) {
    return { growth: null, due: null, cachedBaseline: null };
  }
  const figures = growthBetween(baselineTree, params.headTree, {
    conflictRepair: params.input.roundTask === "conflict-resolve",
  });
  const r = params.rounds;
  const roundsSinceReady =
    r === null
      ? null
      : r.readyMarkedRound > 0
        ? Math.max(0, r.rounds - r.readyMarkedRound)
        : r.rounds;
  const settings = growthSettings();
  const signal =
    settings.ok && roundsSinceReady !== null
      ? growthSignal(figures, roundsSinceReady, settings.value)
      : null;
  return {
    growth: growthPayload(signal, figures, baseline, params.input.head),
    due: signal === null ? null : signal.due,
    cachedBaseline: { head: baseline.head, tree: baselineTree },
  };
}

async function readTimelineEvents(
  pr: string,
  timeoutSec: number,
): Promise<unknown[] | null> {
  if (timeoutSec <= 0) return null;
  const timeline = await readTimeline(pr, { timeoutSec });
  return timeline.ok ? timeline.value : null;
}

async function resolveGrowthInputs(
  input: GrowthStatusInput,
  root: string,
  base: string,
  env: Record<string, string | undefined>,
  gitTimeout: () => number,
  ghTimeout: () => number,
) {
  const history = await readCommitHistory(
    root,
    base,
    input.head,
    env,
    gitTimeout(),
  );
  const commits = history?.commits ?? [];
  const commitsTruncated = history === null ? true : history.truncated;
  const events = await readTimelineEvents(input.pr, ghTimeout());
  const budgetRead = sizeBudgetSetting();
  const hasBudget = budgetRead.ok && budgetRead.value !== null;
  const needsCreatedAt =
    hasBudget ||
    (events !== null && !hasReadyEvent(events) && input.isDraft !== true);
  const createdAt = needsCreatedAt
    ? await resolveCreatedAt(input, ghTimeout())
    : null;
  const snap = await readDriveStateSnapshot(input.pr, {
    scriptPath: input.driveStateScript,
  });
  const state = snap?.ok ? snap.state : null;
  return { commits, commitsTruncated, events, budgetRead, createdAt, state };
}

async function readGrowthStatus(
  input: GrowthStatusInput,
): Promise<GrowthAdvisory> {
  const base = baseRefOf(input);
  if (input.head === "" || base === "") return EMPTY;
  const root = (process.env.DRIVE_PR_WORKTREE ?? "").trim() || process.cwd();
  const env = gitIdentityEnv();
  const gitBaseTimeout = gitCallTimeoutSeconds();
  const gitTimeout = () =>
    callTimeoutSec(gitBaseTimeout, input.helperTimeoutSec, input.budgetLeftSec);
  const ghTimeout = () =>
    callTimeoutSec(
      input.helperTimeoutSec,
      input.helperTimeoutSec,
      input.budgetLeftSec,
    );

  if (!(await hasLocalCommit(root, input.head, env, gitTimeout())))
    return EMPTY;
  const headTree = await numstat(root, base, input.head, env, gitTimeout());
  if (headTree === null) return EMPTY;

  const gathered = await resolveGrowthInputs(
    input,
    root,
    base,
    env,
    gitTimeout,
    ghTimeout,
  );
  const ready = await computeReadyGrowth({
    input,
    root,
    base,
    headTree,
    createdAt: gathered.createdAt,
    events: gathered.events,
    commits: gathered.commits,
    commitsTruncated: gathered.commitsTruncated,
    rounds: gathered.state,
    env,
    gitTimeout,
  });
  if (!gathered.budgetRead.ok) {
    return {
      growth: ready.growth,
      due: ready.due,
      sizeBudget: null,
      note: gathered.budgetRead.failure.reason,
    };
  }
  const budget = gathered.budgetRead.value;
  const sizeBudget =
    budget === null
      ? null
      : await measureBudgetStatus({
          budget,
          root,
          base,
          head: input.head,
          headTree,
          createdAt: gathered.createdAt,
          events: gathered.events,
          commits: gathered.commits,
          commitsTruncated: gathered.commitsTruncated,
          cachedBaseline: ready.cachedBaseline,
          ack: gathered.state
            ? latestSizeBudgetAck(gathered.state.resolvedParks)
            : null,
          env,
          gitTimeout,
        });
  return { growth: ready.growth, due: ready.due, sizeBudget, note: null };
}

interface GrowthReportRef {
  apiHead: string;
  baseHead: string;
  baseRefName: string;
  isDraft: boolean | null;
  createdAt: string;
}

interface GrowthCtxRef {
  driveStateScript: string;
  helperTimeoutSec: number;
  budgetLeftSec?: (() => number | undefined) | undefined;
}

/** The growth advisory fields for `drive-status.ts`'s JSON report, never throwing. */
async function growthFieldsFor(
  pr: string,
  owner: string,
  repo: string,
  report: GrowthReportRef,
  ctx: GrowthCtxRef,
): Promise<GrowthFields> {
  try {
    const g = await readGrowthStatus({
      pr,
      owner,
      repo,
      head: report.apiHead,
      baseHead: report.baseHead,
      baseRefName: report.baseRefName,
      isDraft: report.isDraft,
      createdAt: report.createdAt,
      roundTask: process.env.DRIVE_PR_ROUND_TASK ?? "",
      driveStateScript: ctx.driveStateScript,
      helperTimeoutSec: ctx.helperTimeoutSec,
      budgetLeftSec: ctx.budgetLeftSec,
    });
    if (g.note) {
      process.stderr.write(
        `drive-status: growth advisory on #${pr} is unmeasured: ${g.note}\n`,
      );
    }
    return {
      growth: g.growth,
      growthEscalationDue: g.due,
      sizeBudget: g.sizeBudget,
    };
  } catch (error) {
    process.stderr.write(
      `drive-status: growth advisory on #${pr} is unmeasured: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return NO_GROWTH_FIELDS;
  }
}

/**
 * Enforce `pull_requests.size_budget` at the convergence boundary: returns the
 * updated exit code (`3` allowed, `0` routed to `ROUND_READY`, `1` withheld as
 * `INDETERMINATE`) and the measured `sizeBudget` (when any), mutating `report`
 * only when convergence is withheld. An unreadable base-branch policy leaves the
 * budget unmeasured without withholding convergence (matching the autonomy
 * policy), while a readable policy with an invalid `pull_requests.size_budget`
 * still withholds convergence as `INDETERMINATE`.
 */
export async function enforceConvergenceBudget(
  code: number,
  pr: string,
  owner: string,
  repo: string,
  report: GrowthReportRef & { state: string; reason: string },
  ctx: GrowthCtxRef,
  ensureBase: () => Promise<unknown>,
): Promise<{ code: number; sizeBudget: SizeBudgetStatus | null }> {
  if (code !== 3) return { code, sizeBudget: null };
  const budgetRead = sizeBudgetSetting();
  if (!budgetRead.ok) {
    if (budgetRead.failure.code === "policy-unreadable") {
      process.stderr.write(
        `drive-status: pull_requests.size_budget on #${pr} is unmeasured: ${budgetRead.failure.reason}\n`,
      );
      return { code: 3, sizeBudget: null };
    }
    report.state = "INDETERMINATE";
    report.reason = `cannot verify pull_requests.size_budget before converging #${pr}: ${budgetRead.failure.reason}`;
    return { code: 1, sizeBudget: null };
  }
  if (budgetRead.value === null) return { code: 3, sizeBudget: null };
  await ensureBase();
  const fields = await growthFieldsFor(pr, owner, repo, report, ctx);
  const sb = fields.sizeBudget;
  if (sb === null) {
    report.state = "INDETERMINATE";
    report.reason = `pull_requests.size_budget (${budgetRead.value}) is configured on #${pr}, but the current head (${report.apiHead}) could not be measured against its base before converging`;
    return { code: 1, sizeBudget: null };
  }
  const block = sizeBudgetConvergenceBlock(sb);
  if (block === "indeterminate") {
    report.state = "INDETERMINATE";
    report.reason = `PR #${pr} is over pull_requests.size_budget (${sb.changedLines} > ${sb.budget}), and opening evidence could not be measured to rule out a crossing since opening — reduce the change under the budget or park with drive-state park-budget for explicit human authorization`;
    return { code: 1, sizeBudget: sb };
  }
  if (block === "round-ready") {
    const why =
      sb.authorized?.option === "narrow"
        ? `a person chose to constrain the scope under pull_requests.size_budget (${sb.budget}), but ${report.apiHead} is still at ${sb.changedLines} changed lines`
        : sb.authorized?.option === "other"
          ? `a person gave a free-form answer to the size-budget decision under pull_requests.size_budget (${sb.budget}) without authorizing convergence, and ${report.apiHead} is still at ${sb.changedLines} changed lines`
          : `PR #${pr} crossed pull_requests.size_budget (${sb.changedLines} changed lines against ${sb.budget}, opened at ${sb.openingLines})`;
    report.state = "ROUND_READY";
    report.reason = `${why} — return the change under the budget or park the framed scope decision before converging`;
    return { code: 0, sizeBudget: sb };
  }
  return { code: 3, sizeBudget: sb };
}

/** Resolve the growth fields to attach to a `drive-status.ts` JSON report. */
export async function resolveAdvisoryGrowthFields(
  code: number,
  json: boolean,
  noCount: boolean,
  pr: string,
  owner: string,
  repo: string,
  report: GrowthReportRef,
  ctx: GrowthCtxRef,
  prefetchedBudget: SizeBudgetStatus | null,
): Promise<GrowthFields> {
  if (code === 0 && json && !noCount) {
    return growthFieldsFor(pr, owner, repo, report, ctx);
  }
  return prefetchedBudget === null
    ? NO_GROWTH_FIELDS
    : { ...NO_GROWTH_FIELDS, sizeBudget: prefetchedBudget };
}
