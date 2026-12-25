/**
 * The merge `base-sync.ts` makes, prepared the way `/jig:resolve-conflicts`
 * Step 1 prepares its own, so the two cannot diverge: the branch's own
 * changelog edits are converted and committed first where the repository
 * opted in to the changelog skill, and the merge itself is `start-merge.ts`'s
 * — which compares from where this branch left an earlier base the pull
 * request was stacked on once that base has landed there.
 *
 * The preparation is not optional dressing. A clean `git merge` of the base
 * carries a branch's unconverted changelog edits into the round's push, and
 * compares from git's own merge base, so a stacked pull request's earlier
 * base — present on both sides under different commits — can be folded in from
 * the wrong side without ever reaching conflict resolution.
 *
 * Restoration stays in the caller: this module classifies the attempt and
 * never leaves a half-merged worktree of its own accord.
 */
import { convert } from "../../../shared/changelog/convert.ts";
import { attempt } from "../../../../../../plugin/shared/outcome.ts";
import {
  askForge,
  type AskForge,
} from "../../../shared/conflicts/earlier-base.ts";
import {
  preflightStartMerge,
  startMerge,
} from "../../../shared/conflicts/start-merge.ts";
import { git } from "../../../../../../plugin/shared/drive/proc.ts";

/**
 * `shared/command.ts`'s default deadline is what an unhooked command gets;
 * Step 1's hook-bearing commands pass `--timeout-seconds 3600`, because a
 * repository's hooks may outlast that, and the conversion commit below runs
 * exactly those hooks.
 */
const HOOK_TIMEOUT_SEC = 3600;

/** The commit message Step 1 gives the conversion. */
const CONVERSION_COMMIT_MESSAGE =
  "chore(changelog): move the branch's changelog edits into a change note";

export interface PreparedMergeInput {
  root: string;
  /** The drive's remote (`repository.remote`, else `origin`). */
  remote: string;
  /** The base branch's name, as `start-merge.ts` takes it. */
  baseBranch: string;
  /** The base as a remote-tracking ref: `<remote>/<baseBranch>`. */
  baseRef: string;
  /** The pull request, whose retarget `start-merge.ts` reads. */
  pr: number;
  identityEnv: Record<string, string | undefined>;
}

export type PreparedMerge =
  | { kind: "merged"; mergeCommit: string | null }
  /** Preparation stopped before this attempt changed the tree. */
  | { kind: "refused"; reason: string }
  /** A merge it started that may still be open, with no conflict left. */
  | { kind: "failed"; reason: string }
  /** It stopped on conflicts, leaving the merge open for the caller to restore. */
  | { kind: "conflicts"; reason: string }
  /** The conversion stopped the merge: its exit code and message lines. */
  | { kind: "conversion-refused"; code: number; lines: string[] };

/**
 * The conversion's refusal, or `null` when the merge may go ahead. The
 * dry run writes nothing and reports what it would move, so the ordinary
 * change-note branch pays one read here, and `convert.ts` refuses on
 * uncommitted changes, which the caller's dirty check has already ruled out.
 * Its `attention:` lines are the entries it could not move cleanly, which
 * Step 1 has a person fix before committing, so they refuse before anything
 * is written.
 */
async function convertBeforeMerge(
  root: string,
  baseRef: string,
  identityEnv: Record<string, string | undefined>,
): Promise<
  | { refused: { code: number; lines: string[] } }
  | { refused: null; converted: boolean }
> {
  const what = `cannot convert the branch's changelog edits against ${baseRef}`;
  const preview = attempt("unreadable", what, () =>
    convert(root, baseRef, true),
  );
  if (!preview.ok)
    return { refused: { code: 3, lines: [preview.failure.reason] } };
  const conversion = preview.value;
  if (conversion.problems.length > 0)
    return {
      refused: {
        code: 3,
        lines: [
          `the branch's changelog edits need a person before ${baseRef} can be merged.`,
          "Converting them reported:",
          ...conversion.problems.map((problem) => `  attention: ${problem}`),
          "Nothing was merged. Fix them as /jig:resolve-conflicts Step 1 says, then re-run.",
        ],
      },
    };
  const needed =
    conversion.note !== null ||
    conversion.restored.length > 0 ||
    conversion.reverted.length > 0;
  if (!needed) return { refused: null, converted: false };
  const converted = attempt("unreadable", what, () => convert(root, baseRef));
  if (!converted.ok)
    return { refused: { code: 3, lines: [converted.failure.reason] } };
  // Committed exactly as Step 1 documents it, before the merge.
  const staged = await git(["-C", root, "add", "-A"], {
    stderr: "inherit",
    timeoutSec: HOOK_TIMEOUT_SEC,
    env: identityEnv,
  });
  if (staged.code !== 0)
    return {
      refused: {
        code: 1,
        lines: [
          `could not stage the branch's converted changelog edits (git add exited ${staged.code}).`,
        ],
      },
    };
  const committed = await git(
    ["-C", root, "commit", "-m", CONVERSION_COMMIT_MESSAGE],
    { stderr: "inherit", timeoutSec: HOOK_TIMEOUT_SEC, env: identityEnv },
  );
  if (committed.code === 0) return { refused: null, converted: true };
  return {
    refused: {
      code: 3,
      lines: [
        `the branch's changelog edits were converted but the commit failed (git commit exited ${committed.code}).`,
        "Nothing was merged. Fix or bypass the hook and commit them yourself, then re-run.",
      ],
    },
  };
}

/** Share answers between authorization and earlier-base discovery in one merge. */
function memoizeAsk(ask: AskForge): AskForge {
  const cache = new Map<string, ReturnType<AskForge>>();
  return (query, fields) => {
    const key = `${query}:${JSON.stringify(fields)}`;
    const existing = cache.get(key);
    if (existing !== undefined) return existing;
    const pending = ask(query, fields);
    cache.set(key, pending);
    return pending;
  };
}

/**
 * Prepare the base merge and make it: verify the merge's authorization and
 * preflight checks before touching the branch, convert any unconverted
 * changelog edits next, then run `start-merge.ts`, whose merge base is where
 * this branch left an earlier base that has since landed and whose prepared
 * message records it.
 */
export async function prepareAndMergeBase(
  input: PreparedMergeInput,
): Promise<PreparedMerge> {
  const mergeInput = {
    root: input.root,
    remote: input.remote,
    base: input.baseBranch,
    pr: input.pr,
    ask: askForge(input.root),
  };
  // Verify authorization and local refs before conversion can write or commit.
  const preflight = await preflightStartMerge(mergeInput);
  if (!preflight.ok)
    return { kind: "refused", reason: preflight.report.reason };
  const conversion = await convertBeforeMerge(
    input.root,
    input.baseRef,
    input.identityEnv,
  );
  if (conversion.refused !== null)
    return { kind: "conversion-refused", ...conversion.refused };
  // Conversion hooks can outlast the first authorization read. Reuse forge
  // answers only within the merge that follows conversion.
  const { phase, report: merge } = await startMerge({
    ...mergeInput,
    ask: memoizeAsk(mergeInput.ask),
  });
  if (phase === "preflight" && !conversion.converted)
    return { kind: "refused", reason: merge.reason };
  if (merge.outcome === "merged") {
    const head = await git(["-C", input.root, "rev-parse", "HEAD"], {
      stderr: "ignore",
      timeoutSec: 120,
      env: input.identityEnv,
    });
    return {
      kind: "merged",
      mergeCommit: head.code === 0 ? head.stdout.trim() : null,
    };
  }
  // If a late refusal landed after the conversion commit already moved HEAD,
  // classify it as `failed` so `base-sync.ts` resets back to pre-merge HEAD
  // rather than leaving an unmerged conversion commit behind.
  if (merge.outcome === "refused" && conversion.converted) {
    return { kind: "failed", reason: merge.reason };
  }
  return { kind: merge.outcome, reason: merge.reason };
}
