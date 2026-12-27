// Scope: what the follow-up of a merge starts from: the merged pull request,
// the issue it was opened for with its latest comments, and what an earlier try
// already filed. The host reads it with its own gh, and a worker sees it only
// in the attempt's snapshot, as data that other people wrote.
import { issueItemOfBranch, issueOfBranch } from "@jig/protocol/attempt-branch";
import { githubAuthorTrust } from "@jig/protocol/author-trust";
import { HubRefusal } from "@jig/protocol/enrollment-failure";
import {
  DEFAULT_HOLD_LABELS,
  matchedHoldLabel,
} from "@jig/protocol/hold-labels";
import { FOLLOWUP_COMMENTS } from "@jig/protocol/snapshot-comments";
import { type HostHub, mayAnswerLater } from "./hub.ts";
import { linearWorkOf } from "./linear-claim.ts";
import { marksOf } from "../publisher/marks.ts";
import { publisherDirectory } from "../publisher/publications.ts";
import { type GhArgs, ghCall, type GhCallValues } from "../gh-calls.ts";
import type { HostConfig } from "./config.ts";
import {
  clip,
  CUT,
  IssueIneligible,
  type Issue,
  readIssue,
  snapshotComment,
} from "./issue.ts";
import { AnswerUnreadable, ProgramFailed } from "./process.ts";
import {
  readGitHub,
  RequestLimited,
  untilLimited,
  untilReadable,
} from "./request-limit.ts";
import type { Offer } from "./slot.ts";
import type { Evidence } from "./workspace.ts";

export type FollowupTarget = Extract<
  Offer["target"],
  { targetKind: "followup" }
>;
type Json = Readonly<Record<string, unknown>>;

/** The skill a worker follows. */
export const FOLLOWUP_PROCEDURE = "followup";

const TITLE_LIMIT = 256;
const BODY_LIMIT = 32_768;

const object = (value: unknown): Json =>
  typeof value === "object" && value !== null ? (value as Json) : {};
const list = (value: unknown): readonly Json[] =>
  Array.isArray(value) ? value.map(object) : [];
const text = (value: unknown) => (typeof value === "string" ? value : "");

function commentOf({
  user,
  body,
  created_at: at,
  author_association: authorAssociation,
}: Json) {
  const { login, type } = object(user);
  return snapshotComment(
    text(login) || "ghost",
    text(body),
    Temporal.Instant.from(text(at)).epochMilliseconds,
    githubAuthorTrust({
      author: { __typename: type, login },
      authorAssociation,
    }),
  );
}

/** The issues among `shown` that Jig filed for the merge with this mark. The
 * mark finds them, but anybody who has read it can copy it. */
async function filedIssues(
  shown: unknown,
  mark: string,
  own: (nodeIds: readonly string[]) => Promise<ReadonlySet<string>>,
) {
  // GitHub lists pull requests as issues. A follow-up opens none.
  const marked = answered(shown).filter(
    (one) => !one.pull_request && text(one.body).includes(mark),
  );
  if (!marked.length) return [];
  const nodeIds = marked.map((one) => text(one.node_id));
  if (nodeIds.includes("")) throw damaged();
  const isOwn = await own(nodeIds);
  return marked
    .filter((one) => isOwn.has(text(one.node_id)))
    .map((one) => ({
      issueNumber: Number(one.number),
      title: clip(text(one.title), TITLE_LIMIT),
    }));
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

/** Which issues of a repository the publisher's account wrote, by node ID. */
export type OwnIssues = (
  repo: string,
  nodeIds: readonly string[],
  limits: { readonly signal: AbortSignal; readonly timeoutMs: number },
) => Promise<ReadonlySet<string>>;

export type ReadLinearIssue = (
  workId: string,
  repo: string,
  limits: { readonly signal: AbortSignal; readonly timeoutMs: number },
  options: { readonly openOnly: boolean },
) => Promise<Issue>;

type FollowupReader = Pick<HostConfig, "gh" | "state"> & {
  readonly ownIssues: OwnIssues;
};

const damaged = () =>
  new AnswerUnreadable("The forge's answer about the merge is damaged");
/** A list that GitHub answered, or an error when it answered something else. */
const answered = (value: unknown): readonly Json[] => {
  if (!Array.isArray(value)) throw damaged();
  return list(value);
};

/** What the follow-up works from, or an error that says why it cannot start. */
export async function readMerge(
  config: FollowupReader,
  repo: string,
  target: FollowupTarget,
  limits: { readonly signal: AbortSignal; readonly timeoutMs: number },
  readLinear?: ReadLinearIssue,
  holdLabels: readonly string[] = DEFAULT_HOLD_LABELS,
  now: () => number = Date.now,
): Promise<Evidence> {
  return await readMergeWithHook(
    config,
    repo,
    target,
    limits,
    readLinear,
    holdLabels,
    now,
  );
}

async function readMergeWithHook(
  config: FollowupReader,
  repo: string,
  target: FollowupTarget,
  limits: { readonly signal: AbortSignal; readonly timeoutMs: number },
  readLinear: ReadLinearIssue | undefined,
  holdLabels: readonly string[],
  now: () => number,
  beforeFinalRead?: () => Promise<void>,
): Promise<Evidence> {
  try {
    return await read(
      config,
      repo,
      target,
      limits,
      readLinear,
      holdLabels,
      now,
      beforeFinalRead,
    );
  } catch (error) {
    // An answer that is no JSON, or that says no time.
    if (error instanceof SyntaxError || error instanceof RangeError)
      throw damaged();
    throw error;
  }
}

async function read(
  { gh, state, ownIssues }: FollowupReader,
  repo: string,
  { prNumber, mergeSha, owedArms, issueWorkId, takenOver }: FollowupTarget,
  limits: { readonly signal: AbortSignal; readonly timeoutMs: number },
  readLinear?: ReadLinearIssue,
  holdLabels: readonly string[] = DEFAULT_HOLD_LABELS,
  now: () => number = Date.now,
  beforeFinalRead?: () => Promise<void>,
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
  if (typeof merged !== "boolean") throw damaged();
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
    await beforeFinalRead?.();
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
  const { labels, comments: counted } = await readIssue(
    gh,
    repo,
    itemId,
    limits,
    itself,
    { includeHeaders: true, run: print },
  );
  requireUnheld(labels, holdLabels, itself);
  const mergedAt = Temporal.Instant.from(text(pull.merged_at));
  // The last page may hold only a few of them, so the one before it counts too.
  const last = Math.max(1, Math.ceil(counted / FOLLOWUP_COMMENTS));
  const written: Json[] = [];
  for (const page of last > 1 ? [last - 1, last] : [last])
    written.push(
      ...answered(
        await ask("followupCommentsRead", {
          repo,
          item: itemId,
          perPage: String(FOLLOWUP_COMMENTS),
          page: String(page),
        }),
      ),
    );
  const comments = written.slice(-FOLLOWUP_COMMENTS).flatMap(commentOf);
  const directory = publisherDirectory(state);
  const { key } = marksOf(directory, repo, prNumber, mergeSha);
  const alreadyFiled = await filedIssues(
    await ask("followupFiledIssuesRead", {
      repo,
      since: String(mergedAt),
    }),
    key,
    (nodeIds) => ownIssues(repo, nodeIds, limits),
  );
  await beforeFinalRead?.();
  // Last, after the Hub and all earlier reads settled: what a person changed
  // meanwhile on the issue.
  const latest = await readIssue(gh, repo, itemId, limits, itself, {
    includeHeaders: true,
    run: print,
  });
  requireUnheld(latest.labels, holdLabels, itself);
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
    tracker: { ...latest.issue, comments },
    followup: {
      mergeSha,
      owedArms,
      ...(alreadyFiled.length ? { alreadyFiled } : {}),
    },
  };
}

/** Read the Hub's review evidence, turning unread refusals into waits. */
const askWorld = (world: () => ReturnType<HostHub["world"]>) =>
  world().catch((error: unknown) => {
    if (!(error instanceof HubRefusal)) throw error;
    const isMissing = error.code === "not-found";
    // The Hub could not read it either, and says when to ask again.
    if (
      error.code === "dependency-unavailable" ||
      (isMissing && error.retryMs !== undefined)
    )
      throw new RequestLimited(error.message, error.retryMs);
    // Older Hubs can still serve the tracker arm.
    if (isMissing) return undefined;
    throw error;
  });

const isStaleHubRefusal = (error: unknown) =>
  error instanceof HubRefusal && error.code === "stale-revision";

/** The host reads review evidence through the Hub's budgeted GitHub reader in
 * parallel with its earlier reads, then reads the issue itself strictly last. */
async function readMergeWithThreads(
  world: (signal: AbortSignal) => ReturnType<HostHub["world"]>,
  evidenceRevision: number,
  isRunning: boolean,
  ...[
    config,
    repo,
    target,
    limits,
    readLinear,
    holdLabels = DEFAULT_HOLD_LABELS,
    now = Date.now,
  ]: Parameters<typeof readMerge>
): Promise<Evidence> {
  const phase1 = new AbortController();
  const shared = AbortSignal.any([limits.signal, phase1.signal]);
  const sharedLimits = { signal: shared, timeoutMs: limits.timeoutMs };
  let cancelledByMerge = false;
  let hubAborted: unknown;
  const asked = Promise.allSettled([
    askWorld(() => world(shared)).catch((error: unknown) => {
      if (
        !cancelledByMerge &&
        (isStaleHubRefusal(error) ||
          (isRunning &&
            (error instanceof RequestLimited || mayAnswerLater(error))))
      ) {
        hubAborted = error;
        phase1.abort(error);
      }
      throw error;
    }),
  ]);
  let settledWorld:
    | PromiseSettledResult<Awaited<ReturnType<HostHub["world"]>> | undefined>
    | undefined;
  const waitWorld = async () => {
    [settledWorld] = await asked;
    if (settledWorld.status === "rejected") {
      const { reason } = settledWorld;
      if (
        isRunning ||
        isStaleHubRefusal(reason) ||
        mayAnswerLater(reason) ||
        limits.signal.aborted
      )
        throw reason;
    }
  };
  let merged: Evidence;
  try {
    merged = await readMergeWithHook(
      config,
      repo,
      target,
      sharedLimits,
      readLinear,
      holdLabels,
      now,
      waitWorld,
    );
  } catch (error) {
    cancelledByMerge = true;
    phase1.abort();
    const [hubResult] = await asked;
    if (hubResult.status === "rejected") {
      const { reason } = hubResult;
      if (
        isStaleHubRefusal(reason) ||
        (isRunning && hubAborted !== undefined && hubAborted === reason)
      )
        throw reason;
    }
    throw error;
  }
  if (!settledWorld) [settledWorld] = await asked;
  if (settledWorld.status === "rejected") throw settledWorld.reason;
  const review = settledWorld.value;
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
  config: FollowupReader,
  hub: Pick<HostHub, "world">,
  workId: string,
  evidenceRevision: number,
  repo: string,
  target: FollowupTarget,
  readLinear: ReadLinearIssue | undefined,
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
            (worldSignal) =>
              hub.world(workId, true, {
                signal: worldSignal,
                deadlineMs: remaining.timeoutMs,
              }),
            evidenceRevision,
            isRunning,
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
    return isRunning ? untilReadable(readNow) : untilLimited(readNow);
  };
}
