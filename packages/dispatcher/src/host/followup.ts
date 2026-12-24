// Scope: what the follow-up of a merge starts from: the merged pull request,
// the issue it was opened for with its latest comments, and what an earlier try
// already filed. The host reads it with its own gh, and a worker sees it only
// in the attempt's snapshot, as data that other people wrote.
import { issueItemOfBranch, issueOfBranch } from "@jig/protocol/attempt-branch";
import { HubRefusal } from "@jig/protocol/enrollment-failure";
import {
  DEFAULT_HOLD_LABELS,
  matchedHoldLabel,
} from "@jig/protocol/hold-labels";
import { FOLLOWUP_COMMENTS } from "@jig/protocol/snapshot-comments";
import type { HostHub } from "./hub.ts";
import { linearWorkOf } from "./linear-claim.ts";
import { marksOf } from "../publisher/marks.ts";
import { publisherDirectory } from "../publisher/publications.ts";
import { type GhArgs, ghCall, type GhCallValues } from "../gh-calls.ts";
import type { HostConfig } from "./config.ts";
import { clip, CUT, type Issue, IssueIneligible, readIssue } from "./issue.ts";
import { ProgramFailed } from "./process.ts";
import { readGitHub, untilLimited } from "./request-limit.ts";
import type { Offer } from "./slot.ts";
import type { Evidence } from "./workspace.ts";

export type FollowupTarget = Extract<
  Offer["target"],
  { targetKind: "followup" }
>;
type Comment = NonNullable<Issue["comments"]>[number];
type Json = Readonly<Record<string, unknown>>;

/** The skill a worker follows. */
export const FOLLOWUP_PROCEDURE = "followup";

const TITLE_LIMIT = 256;
const BODY_LIMIT = 32_768;
const COMMENT_LIMIT = 8_192;

const object = (value: unknown): Json =>
  typeof value === "object" && value !== null ? (value as Json) : {};
const list = (value: unknown): readonly Json[] =>
  Array.isArray(value) ? value.map(object) : [];
const text = (value: unknown) => (typeof value === "string" ? value : "");

function commentOf({ user, body, created_at: at }: Json): Comment {
  return {
    author: clip(text(object(user).login) || "ghost", 128),
    body: clip(text(body).trim(), COMMENT_LIMIT, CUT) || "(no text)",
    createdAtMs: Temporal.Instant.from(text(at)).epochMilliseconds,
  };
}

/** Throw `IssueIneligible` when `labels` carry a configured hold label. The
 * labels of a merged pull request that stands for its own issue are left alone,
 * as on every merged pull request. */
function requireUnheld(
  labels: readonly string[],
  holdLabels: readonly string[],
  isMergedPull = false,
) {
  if (isMergedPull) return;
  const hold = matchedHoldLabel(labels, holdLabels);
  if (hold) throw new IssueIneligible(`The issue has the label ${hold}`);
}

/** What the follow-up works from, or an error that says why it cannot start. */
export async function readMerge(
  ...asked: Parameters<typeof read>
): Promise<Evidence> {
  try {
    return await read(...asked);
  } catch (error) {
    // An answer that is no JSON, or that says no time.
    if (error instanceof SyntaxError || error instanceof RangeError)
      throw new ProgramFailed("The forge's answer about the merge is damaged");
    throw error;
  }
}

async function read(
  { gh, state }: Pick<HostConfig, "gh" | "state">,
  repo: string,
  { prNumber, mergeSha, owedArms, issueWorkId, takenOver }: FollowupTarget,
  limits: { readonly signal: AbortSignal; readonly timeoutMs: number },
  readLinear?: (
    workId: string,
    repo: string,
    limits: { readonly signal: AbortSignal; readonly timeoutMs: number },
    options: { readonly openOnly: boolean },
  ) => Promise<Issue>,
  holdLabels: readonly string[] = DEFAULT_HOLD_LABELS,
  now: () => number = Date.now,
): Promise<Evidence> {
  const print = (args: GhArgs) => readGitHub(gh, args, limits, now);
  const ask = async (
    name:
      | "followupPullRead"
      | "followupIssueRead"
      | "followupCommentsRead"
      | "followupFiledIssuesRead",
    values: GhCallValues,
  ): Promise<unknown> => JSON.parse(await print(ghCall(name, values)));
  // A hold label on a merged pull request is left alone: some repositories set
  // `jig:hold` after merge to keep an older dispatcher from repeating work, so
  // only holds on the issue (or Hub controls) keep a follow-up from launching.
  const pull = object(
    await ask("followupPullRead", { repo, pr: String(prNumber) }),
  );
  const { head, base, merged, merge_commit_sha: merge, title, body } = pull;
  const { ref, sha: headSha } = object(head);
  const branch = text(ref);
  const linear = linearWorkOf(issueWorkId);
  if (linear) {
    if (
      merged !== true ||
      merge !== mergeSha ||
      (!takenOver && issueItemOfBranch(branch) !== linear.itemId)
    )
      throw new ProgramFailed("The forge does not show the merge of the offer");
    if (!readLinear)
      throw new ProgramFailed(
        "This host is not configured to read Linear issues",
      );
    const issue = await readLinear(issueWorkId as string, repo, limits, {
      openOnly: false,
    });
    requireUnheld(issue.labels, holdLabels);
    return {
      pr: {
        prNumber,
        branch,
        headSha: text(headSha),
        baseSha: text(object(base).sha),
        mergeSha,
        mergeableState: "unknown",
        title: clip(text(title), TITLE_LIMIT),
        body: clip(text(body), BODY_LIMIT, CUT),
      },
      tracker: issue,
      followup: { mergeSha, owedArms },
    };
  }
  // A pull request that was handed over without an issue stands for itself.
  const itemId = takenOver
    ? issueWorkId?.split(":").at(-1)
    : issueOfBranch(branch);
  if (merged !== true || merge !== mergeSha || !itemId)
    throw new ProgramFailed("The forge does not show the merge of the offer");
  // A pull request taken over without an issue is its own issue.
  const itself = takenOver && itemId === String(prNumber);
  const {
    issue,
    labels,
    comments: counted,
  } = await readIssue(gh, repo, itemId, limits, itself, {
    includeHeaders: true,
    run: print,
  });
  requireUnheld(labels, holdLabels, itself);
  const mergedAt = Temporal.Instant.from(text(pull.merged_at));
  // The last page may hold only a few of them, so the one before it counts too.
  const last = Math.max(1, Math.ceil(counted / FOLLOWUP_COMMENTS));
  const written: Json[] = [];
  for (const page of last > 1 ? [last - 1, last] : [last])
    written.push(
      ...list(
        await ask("followupCommentsRead", {
          repo,
          item: itemId,
          perPage: String(FOLLOWUP_COMMENTS),
          page: String(page),
        }),
      ),
    );
  const comments = written.slice(-FOLLOWUP_COMMENTS).map(commentOf);
  const directory = publisherDirectory(state);
  const { key } = marksOf(directory, repo, prNumber, mergeSha);
  const filed = list(
    await ask("followupFiledIssuesRead", {
      repo,
      since: String(mergedAt),
    }),
  )
    .filter((one) => text(one.body).includes(key))
    .map((one) => `- #${Number(one.number)} ${text(one.title)}`);
  return {
    pr: {
      prNumber,
      branch,
      headSha: text(headSha),
      baseSha: text(object(base).sha),
      mergeSha,
      mergeableState: "unknown",
      title: clip(text(title), TITLE_LIMIT),
      body: clip(text(body), BODY_LIMIT, CUT),
    },
    tracker: {
      ...issue,
      comments: [
        ...comments,
        ...(filed.length
          ? [
              {
                author: "jig",
                body: clip(
                  `An earlier follow-up of this merge already filed:\n${filed.join("\n")}`,
                  COMMENT_LIMIT,
                  CUT,
                ),
                createdAtMs: mergedAt.epochMilliseconds,
              },
            ]
          : []),
      ],
    },
    followup: { mergeSha, owedArms },
  };
}

/** The host reads review evidence through the Hub's budgeted GitHub reader. */
async function readMergeWithThreads(
  world: () => ReturnType<HostHub["world"]>,
  evidenceRevision: number,
  ...[config, repo, target, limits, readLinear, holdLabels, now]: Parameters<
    typeof readMerge
  >
): Promise<Evidence> {
  const merged = await readMerge(
    config,
    repo,
    target,
    limits,
    readLinear,
    holdLabels,
    now,
  );
  const review = await world().catch((error: unknown) => {
    // Older Hubs can still serve the tracker arm.
    if (error instanceof HubRefusal && error.code === "not-found")
      return undefined;
    throw error;
  });
  if (
    review &&
    (review.repo !== repo || review.evidenceRevision !== evidenceRevision)
  )
    throw new ProgramFailed(
      "The Hub's review evidence does not match the follow-up",
    );
  return { ...merged, ...(review?.threads ? { threads: review.threads } : {}) };
}

/** Read a follow-up's evidence against the hold labels at `target.mergeSha`. */
export function readFollowupEvidence(
  config: Pick<HostConfig, "gh" | "state">,
  hub: Pick<HostHub, "world">,
  workId: string,
  evidenceRevision: number,
  repo: string,
  target: FollowupTarget,
  readLinear: Parameters<typeof readMerge>[4],
  withHolds: <T>(
    repo: string,
    baseSha: string,
    limits: { readonly signal: AbortSignal; readonly timeoutMs: number },
    read: (
      holdLabels: readonly string[],
      remaining: { readonly signal: AbortSignal; readonly timeoutMs: number },
    ) => Promise<T>,
    isRunning?: boolean,
  ) => Promise<T>,
  now: () => number,
) {
  return (signal: AbortSignal, timeoutMs: number, isRunning: boolean) => {
    const readNow = () =>
      withHolds(
        repo,
        target.mergeSha,
        { signal, timeoutMs },
        (holdLabels, remaining) =>
          readMergeWithThreads(
            () =>
              hub.world(workId, true, {
                signal: remaining.signal,
                deadlineMs: remaining.timeoutMs,
              }),
            evidenceRevision,
            config,
            repo,
            target,
            remaining,
            readLinear,
            holdLabels,
            now,
          ),
        isRunning,
      );
    return isRunning ? readNow() : untilLimited(readNow);
  };
}
