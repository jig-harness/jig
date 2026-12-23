/**
 * Read this round's growth and the each-round size-budget recheck for
 * `drive-status.ts --json`. Every read here is BEST-EFFORT: a head that is
 * not a local commit, an unreadable timeline or state, a failed diff or an
 * invalid setting leaves the advisory fields unmeasured (`null`) and never
 * changes the gate's state or its exit code.
 *
 * The baseline head is derived once per round from the pull request's
 * timeline (`readyBaselineHead` in `growth.ts`): the earliest
 * `ready_for_review` event, or the opening head when there was none. The
 * trees compared are both the pull request's net diff against its base
 * (`git diff --numstat <base>...<head>`), which leaves a base merge's
 * imports out of the growth.
 */
import {
  ghCall,
  git,
  gitCallTimeoutSeconds,
  gitIdentityEnv,
  helperTimeoutSeconds,
} from "../../../../../../../plugin/shared/drive/proc.ts";
import { readTimeline } from "../pr-timeline.ts";
import { readDriveStateSnapshot } from "../state/client.ts";
import {
  type GrowthCommit,
  growthBetween,
  growthPayload,
  growthSignal,
  measureTree,
  readyBaselineHead,
  sizeBudgetStatus,
  type SizeBudgetStatus,
  type TreeStats,
} from "./growth.ts";
import { growthSettings, sizeBudgetSetting } from "./growth-config.ts";
import { parseMs } from "../../../../../../../plugin/shared/time.ts";

export interface GrowthAdvisory {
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

async function numstat(
  root: string,
  base: string,
  head: string,
  env: Record<string, string | undefined>,
  timeoutSec: number,
): Promise<TreeStats | null> {
  const res = await git(["diff", "--numstat", `${base}...${head}`], {
    cwd: root,
    env,
    timeoutSec,
  });
  return res.code === 0 ? measureTree(res.stdout) : null;
}

export interface GrowthStatusInput {
  pr: string;
  owner: string;
  repo: string;
  head: string;
  baseHead: string;
  baseRefName: string;
  isDraft: boolean | null;
  roundTask: string;
  driveStateScript: string;
  helperTimeoutSec: number;
}

export async function readGrowthStatus(
  input: GrowthStatusInput,
): Promise<GrowthAdvisory> {
  if (input.head === "") return EMPTY;
  const root = (process.env.DRIVE_PR_WORKTREE ?? "").trim() || process.cwd();
  const env = gitIdentityEnv();
  const timeoutSec = gitCallTimeoutSeconds();
  const headCheck = await git(["cat-file", "-e", `${input.head}^{commit}`], {
    cwd: root,
    env,
    timeoutSec,
  });
  if (headCheck.code !== 0) return EMPTY;
  const base =
    input.baseHead !== ""
      ? input.baseHead
      : input.baseRefName !== ""
        ? `origin/${input.baseRefName}`
        : "";
  if (base === "") return EMPTY;

  const log = await git(
    [
      "log",
      "--format=%H%x09%cI",
      "--first-parent",
      "-n",
      "200",
      `${base}..${input.head}`,
    ],
    { cwd: root, env, timeoutSec },
  );
  if (log.code !== 0) return EMPTY;
  const commits = parseCommitLog(log.stdout);

  const timeline = await readTimeline(input.pr);
  const events = timeline.ok ? timeline.value : [];
  const hasReady =
    timeline.ok &&
    events.some(
      (e) =>
        typeof e === "object" &&
        e !== null &&
        (e as { event?: unknown }).event === "ready_for_review",
    );
  let createdAt: string | null = null;
  if (!hasReady && (timeline.ok || input.isDraft !== true)) {
    const created = await ghCall(
      [
        "api",
        `repos/${input.owner}/${input.repo}/pulls/${input.pr}`,
        "--jq",
        ".created_at",
      ],
      { timeoutSec: helperTimeoutSeconds() },
    );
    if (created.code === 0) {
      const text = created.stdout.trim();
      if (text !== "" && Number.isFinite(parseMs(text))) createdAt = text;
    }
  }
  const baseline = readyBaselineHead({
    createdAt,
    events: timeline.ok ? events : [],
    commits,
  });
  if (baseline.head === null) return EMPTY;

  const baselineTree = await numstat(
    root,
    base,
    baseline.head,
    env,
    timeoutSec,
  );
  const headTree = await numstat(root, base, input.head, env, timeoutSec);
  if (baselineTree === null || headTree === null) return EMPTY;

  const figures = growthBetween(baselineTree, headTree, {
    conflictRepair: input.roundTask === "conflict-resolve",
  });

  const snap = await readDriveStateSnapshot(input.pr, {
    scriptPath: input.driveStateScript,
  });
  let roundsSinceReady: number | null = null;
  if (snap?.ok) {
    const state = snap.state;
    roundsSinceReady =
      state.readyMarkedRound > 0
        ? Math.max(0, state.rounds - state.readyMarkedRound)
        : state.rounds;
  }

  const settings = growthSettings();
  const signal =
    settings.ok && roundsSinceReady !== null
      ? growthSignal(figures, roundsSinceReady, settings.value)
      : null;
  const growth = growthPayload(signal, figures, baseline, input.head);

  const budgetRead = sizeBudgetSetting();
  let sizeBudget: SizeBudgetStatus | null = null;
  let budgetNote: string | null = null;
  if (!budgetRead.ok) budgetNote = budgetRead.failure.reason;
  else if (budgetRead.value !== null) {
    let openingLines: number | null = totalLines(baselineTree);
    const opening = readyBaselineHead({
      createdAt,
      events: [],
      commits,
    });
    if (opening.head !== null && opening.head !== baseline.head) {
      const openingTree = await numstat(
        root,
        base,
        opening.head,
        env,
        timeoutSec,
      );
      openingLines = openingTree === null ? null : totalLines(openingTree);
    }
    sizeBudget = sizeBudgetStatus(
      budgetRead.value,
      openingLines,
      totalLines(headTree),
    );
  }

  return {
    growth,
    due: signal === null ? null : signal.due,
    sizeBudget,
    note: budgetNote,
  };
}

export interface GrowthFields {
  growth: Record<string, unknown> | null;
  growthEscalationDue: boolean | null;
  sizeBudget: SizeBudgetStatus | null;
}

const NO_FIELDS: GrowthFields = {
  growth: null,
  growthEscalationDue: null,
  sizeBudget: null,
};

/** The growth advisory fields for `drive-status.ts`'s JSON report, never throwing. */
export async function growthFieldsFor(
  pr: string,
  owner: string,
  repo: string,
  report: {
    apiHead: string;
    baseHead: string;
    baseRefName: string;
    isDraft: boolean | null;
  },
  ctx: { driveStateScript: string; helperTimeoutSec: number },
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
      roundTask: process.env.DRIVE_PR_ROUND_TASK ?? "",
      driveStateScript: ctx.driveStateScript,
      helperTimeoutSec: ctx.helperTimeoutSec,
    });
    if (g.note)
      process.stderr.write(
        `drive-status: growth advisory on #${pr} is unmeasured: ${g.note}\n`,
      );
    return {
      growth: g.growth,
      growthEscalationDue: g.due,
      sizeBudget: g.sizeBudget,
    };
  } catch (error) {
    process.stderr.write(
      `drive-status: growth advisory on #${pr} is unmeasured: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return NO_FIELDS;
  }
}
