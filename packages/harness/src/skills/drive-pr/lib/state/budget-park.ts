/**
 * `drive-state.ts park-budget [PR] --round R --head SHA --changed-lines N --budget B`:
 * the size-budget recheck's park (`growth.ts`'s `sizeBudgetStatus`).
 *
 * Builds the canonical `sizeBudgetDecision` (`budget-decision.ts`) itself,
 * validates the crossing data against `pull_requests.size_budget` (and local
 * git diff when the commits are present), re-reads the pull request on the
 * forge to confirm it is still `OPEN` on `head`, resolves the park class
 * (`scope`, or `human-decision` when a custom `autonomy.park_classes` omits
 * `scope`), and records the park atomically against round `R`.
 */
import {
  parkClasses,
  readPolicySnapshot,
} from "../../../../../../../plugin/shared/autonomy.ts";
import { isDigits } from "../../../../../../../plugin/shared/cli.ts";
import { layeredConfig } from "../../../../../../../plugin/shared/consumer.ts";
import {
  fail,
  isGitSha,
} from "../../../../../../../plugin/shared/drive/cli.ts";
import {
  git,
  gitCallTimeoutSeconds,
  gitIdentityEnv,
} from "../../../../../../../plugin/shared/drive/proc.ts";
import { cachedRepoView } from "../gh-conditional.ts";
import { totalLines } from "../status/growth.ts";
import { sizeBudgetSetting } from "../status/growth-config.ts";
import { measureHead, readMeasuredBase } from "../status/growth-measure.ts";
import { readPrSnapshot } from "../status/pr-snapshot.ts";
import {
  resolveSizeBudgetClass,
  sizeBudgetDecision,
  sizeBudgetKey,
} from "./budget-decision.ts";
import { framedParkDecision } from "./framed-park.ts";
import type { StateStore } from "./store.ts";

function parseCrossingArgs(a: {
  restoreRound: string;
  sha: string;
  changedLines: string;
  budget: string;
}): { round: number; head: string; changedLines: number; budget: number } {
  if (!isDigits(a.restoreRound))
    fail(2, "park-budget requires --round R, the round drive-status counted");
  if (!isGitSha(a.sha))
    fail(2, "park-budget requires --head SHA (a full 40-character commit SHA)");
  if (!isDigits(a.changedLines))
    fail(2, "park-budget requires --changed-lines N (a whole number)");
  if (!isDigits(a.budget))
    fail(2, "park-budget requires --budget B (a positive whole number)");
  const round = Number.parseInt(a.restoreRound, 10);
  const changedLines = Number.parseInt(a.changedLines, 10);
  const budget = Number.parseInt(a.budget, 10);
  if (budget < 1)
    fail(2, `park-budget: --budget must be at least 1 (got ${budget})`);
  if (changedLines <= budget)
    fail(
      2,
      `park-budget: --changed-lines ${changedLines} is not over --budget ${budget}; nothing crossed the budget`,
    );
  return { round, head: a.sha, changedLines, budget };
}

async function verifyOpenOnHead(
  pr: string,
  head: string,
): Promise<{ baseHead: string }> {
  const repoRes = await cachedRepoView([
    "--json",
    "owner,name",
    "-q",
    '.owner.login + " " + .name',
  ]);
  if (repoRes.code !== 0) {
    fail(
      1,
      `park-budget: cannot resolve repository for PR #${pr} before parking (${repoRes.stderrTail || repoRes.stderr})`,
    );
  }
  const [owner, repo] = repoRes.stdout.trim().split(/\s+/);
  if (!owner || !repo) {
    fail(1, `park-budget: cannot parse repository owner/name for PR #${pr}`);
  }
  const snap = await readPrSnapshot(owner, repo, pr, "still-on-head");
  if (!snap.ok) {
    fail(
      1,
      `park-budget: cannot verify PR #${pr} is still open on ${head} (${snap.reason})`,
    );
  }
  if (snap.snapshot.state !== "OPEN") {
    fail(
      2,
      `park-budget: PR #${pr} is ${snap.snapshot.state}, not OPEN; refusing to park a closed or merged pull request`,
    );
  }
  if (snap.snapshot.headRefOid !== head) {
    fail(
      2,
      `park-budget: PR #${pr} moved to ${snap.snapshot.headRefOid} (expected ${head}); re-run drive-status before parking`,
    );
  }
  return { baseHead: snap.snapshot.baseRefOid };
}

/** Whether every one of `shas` is a commit in the local repository at `root`. */
async function commitsPresent(
  root: string,
  shas: readonly string[],
): Promise<boolean> {
  for (const sha of shas) {
    const res = await git(["cat-file", "-e", `${sha}^{commit}`], {
      cwd: root,
      env: gitIdentityEnv(),
      timeoutSec: gitCallTimeoutSeconds(),
    });
    if (res.code !== 0) return false;
  }
  return true;
}

async function verifyLocalDiffIfPresent(
  baseHead: string,
  head: string,
  changedLines: number,
  budget: number,
): Promise<void> {
  if (baseHead === "") return;
  const root = (process.env.DRIVE_PR_WORKTREE ?? "").trim() || process.cwd();
  if (!(await commitsPresent(root, [baseHead, head]))) return;
  const from = await readMeasuredBase(
    root,
    baseHead,
    gitCallTimeoutSeconds,
    (warning) => process.stderr.write(`park-budget: ${warning}\n`),
  );
  const tree = from === null ? null : await measureHead(from, head);
  if (tree === null) {
    fail(
      1,
      `park-budget: the diff ${baseHead.slice(0, 12)}...${head.slice(0, 12)} is present but cannot be measured by the base's size exclusions; refusing to park an unverified --changed-lines ${changedLines}`,
    );
  }
  const measured = totalLines(tree);
  if (measured <= budget) {
    fail(
      2,
      `park-budget: local diff ${baseHead.slice(0, 12)}...${head.slice(0, 12)} measures ${measured} lines, which is not over budget ${budget}`,
    );
  }
  if (measured !== changedLines) {
    fail(
      2,
      `park-budget: --changed-lines ${changedLines} does not match measured diff ${measured} lines at ${head.slice(0, 12)}`,
    );
  }
}

export async function parkBudget(
  store: StateStore,
  pr: string,
  a: {
    restoreRound: string;
    sha: string;
    changedLines: string;
    budget: string;
    paths: string[];
  },
): Promise<number> {
  const { round, head, changedLines, budget } = parseCrossingArgs(a);
  const current = store.read().state.rounds;
  if (round < 1 || round !== current) {
    fail(
      2,
      `park-budget: --round ${round} is not the current round (${current}); the recheck parks only the round it judged`,
    );
  }
  const configured = sizeBudgetSetting();
  if (!configured.ok) {
    fail(
      2,
      `park-budget: pull_requests.size_budget cannot be read (${configured.failure.reason})`,
    );
  }
  if (configured.value === null) {
    fail(2, "park-budget: pull_requests.size_budget is not configured");
  }
  if (configured.value !== budget) {
    fail(
      2,
      `park-budget: --budget ${budget} does not match configured pull_requests.size_budget (${configured.value})`,
    );
  }
  const { baseHead } = await verifyOpenOnHead(pr, head);
  await verifyLocalDiffIfPresent(baseHead, head, changedLines, budget);
  const policy = readPolicySnapshot();
  const classes = parkClasses(layeredConfig(), process.env, policy);
  const parkClass = resolveSizeBudgetClass(classes);
  const decision = sizeBudgetDecision(
    pr,
    round,
    changedLines,
    budget,
    head,
    parkClass,
  );
  return framedParkDecision(
    store,
    {
      key: sizeBudgetKey(round),
      kind: "finding",
      parkClass,
      reason: "",
      paths: a.paths,
    },
    decision,
    (s) => {
      if (s.rounds !== round) {
        fail(
          2,
          `park-budget: the round moved to ${s.rounds} before round ${round}'s park was recorded`,
        );
      }
      return s;
    },
  );
}
