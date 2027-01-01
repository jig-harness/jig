// Scope: Linear-backed follow-up tracker adapter and Linear pickup title helper
// for the publisher. Keeps GitHub merge verification alongside Linear reads,
// comments (with pull request link + HMAC mark), and workflow state transitions.
import { issueSourceKind } from "@jig/protocol/source-kind";
import { issueItemOfBranch } from "@jig/protocol/attempt-branch";
import { jiraRefusal } from "../host/jira-claim.ts";
import { githubApi } from "./forge.ts";
import {
  isOpenLinearState,
  linearClient,
  type LinearRoute,
  linearRoute,
  parseLinearWorkId,
  resolveLinearState,
  withIssueKey,
} from "./linear.ts";
import { person, StateStays } from "./problem.ts";
import { type PublisherSettings, tokenUse } from "./settings.ts";
import {
  githubMergeReader,
  githubTracker,
  type ObservedWrite,
  type Tracker,
  type Written,
} from "./tracker.ts";

/** Whether the work is a Linear issue. One of a source without a tracker here
 * is refused, so it never reads as GitHub's. */
function isLinearIssue(workId: string): boolean {
  const kind = issueSourceKind(workId);
  if (kind === undefined || kind === "github") return false;
  if (kind === "linear") return parseLinearWorkId(workId) !== undefined;
  throw person(
    "linear-work-invalid",
    `Unsupported source: this host has no tracker of kind ${kind}`,
  );
}

/** Resolve and validate a Linear route for a pickup or follow-up claim. */
function requireLinearRoute(
  settings: PublisherSettings,
  workId: string,
  repo: string,
): LinearRoute | undefined {
  if (!isLinearIssue(workId)) return undefined;
  const checked = linearRoute(settings.linear, workId, repo);
  if ("refusal" in checked) throw person(checked.code, checked.detail);
  return checked.route;
}

/** Verify a Linear pickup issue's key from Linear and include it in the title.
 * Says what the description is now, if Linear shows it. */
export async function linearPickupIssue(
  settings: PublisherSettings,
  workId: string,
  repo: string,
  title: string,
): Promise<
  | { readonly title: string; readonly description: string | undefined }
  | undefined
> {
  const route = requireLinearRoute(settings, workId, repo);
  if (!route) return undefined;
  const client = linearClient(
    route.work.organizationId,
    route.org.endpoint,
    tokenUse.of(route.org.tokenFile),
  );
  const read = await client.readIssue(route.work.teamId, route.work.itemId, {
    openOnly: false,
  });
  return {
    title: withIssueKey(title, read.issueKey),
    description: read.bodyIncomplete ? undefined : read.issue.body,
  };
}

/** Tracker adapter for settling a Linear issue after its GitHub PR merges. */
function linearFollowupTracker(
  settings: PublisherSettings,
  route: LinearRoute,
  repo: string,
  githubToken: () => string,
  takenOver: boolean,
) {
  const forge = githubApi(settings.forge.api, repo, githubToken);
  const linearToken = tokenUse.of(route.org.tokenFile);
  const client = linearClient(
    route.work.organizationId,
    route.org.endpoint,
    linearToken,
  );
  const { teamId, itemId } = route.work;

  return {
    token: linearToken,
    prUrl: (prNumber: number) =>
      `${settings.forge.git}/${repo}/pull/${prNumber}`,
    merge: githubMergeReader(
      forge,
      (branch) =>
        takenOver || (branch && issueItemOfBranch(branch) === itemId)
          ? itemId
          : undefined,
      "linear-merge-not-found",
    ),

    async issue(number: string, targetState?: string, signal?: AbortSignal) {
      const state = await client.isClosed(
        teamId,
        number,
        targetState ?? route.team.settleState,
        signal,
      );
      return {
        isClosed: state.isClosed,
        inTargetState: state.inTargetState,
        revision: state.revision,
        targetState: state.targetStateName,
        issueKey: state.issueKey,
        labels: state.labels,
        labelsIncomplete: state.labelsIncomplete,
        body: state.body,
        bodyIncomplete: state.bodyIncomplete,
        ...(state.url ? { url: state.url } : {}),
      };
    },

    reopened: (number: string, sinceMs: number) =>
      client.reopened(teamId, number, sinceMs),

    commented: (number: string, mark: string, _sinceMs: number) =>
      client.commented(teamId, number, mark),

    filed: (mark: string, sinceMs: number, signal?: AbortSignal) =>
      client.filed(teamId, itemId, mark, sinceMs, signal),

    incompleteFiling: (mark: string, _sinceMs: number, signal?: AbortSignal) =>
      client.incompleteFiling(teamId, itemId, mark, signal),

    comment: (number: string, body: string, mark: string): Promise<Written> =>
      client.comment(teamId, number, body, mark),

    file: (
      title: string,
      body: string,
      mark: string,
      signal?: AbortSignal,
    ): Promise<Written> =>
      client.createFollowup(teamId, itemId, title, body, mark, signal),

    relateFiling: (mark: string, signal?: AbortSignal): Promise<Written> =>
      client.relateFollowup(teamId, itemId, mark, signal),

    canPark: (number: string, state: string) =>
      client.canPark(teamId, number, state),

    park: (
      number: string,
      state: string,
      _replaces: readonly string[],
      signal?: AbortSignal,
    ): Promise<Written> =>
      client.applyState(
        teamId,
        number,
        state,
        (read) => {
          if (read.isClosed)
            throw new StateStays(
              "The issue was closed meanwhile, so it stays closed",
            );
          if (!isOpenLinearState(resolveLinearState(read.teamStates, state)))
            throw new StateStays(
              "Linear no longer shows an open parking state",
            );
          return undefined;
        },
        signal,
      ),

    close(number: string, targetState?: string): Promise<Written> {
      const target = targetState ?? route.team.settleState ?? "Done";
      return client.applyState(teamId, number, target, (read) => {
        if (
          read.isClosed &&
          read.stateId !== resolveLinearState(read.teamStates, target).id
        )
          throw new StateStays(
            "The issue was closed in another state, so that state stays",
          );
        return undefined;
      });
    },
  };
}

/** Whether a prepared publication's route to Linear or Jira (if any) is still configured. */
export function linearAllowed(
  settings: PublisherSettings,
  prepared: {
    readonly workId: string;
    readonly repo: string;
    readonly followup?: { readonly issueWorkId?: string };
  },
): boolean {
  const id = prepared.followup?.issueWorkId ?? prepared.workId;
  const kind = issueSourceKind(id);
  if (kind === undefined || kind === "github") return true;
  if (kind === "jira")
    return !prepared.followup && !jiraRefusal(settings, id, prepared.repo);
  return !("refusal" in linearRoute(settings.linear, id, prepared.repo));
}

/** Pick the GitHub or Linear follow-up tracker and token checker for a merge. */
export function followupTrackerFor(
  settings: PublisherSettings,
  repo: string,
  {
    issueWorkId,
    takenOver = false,
  }: { readonly issueWorkId?: string; readonly takenOver?: boolean },
  githubToken: ReturnType<typeof tokenUse.of>,
): {
  readonly tracker: FollowupTracker;
  readonly token: ReturnType<typeof tokenUse.of>;
  readonly issueWorkId?: string;
  readonly prUrl?: string;
  readonly label: string;
} {
  const route = issueWorkId
    ? requireLinearRoute(settings, issueWorkId, repo)
    : undefined;
  if (!route)
    return {
      tracker: githubTracker(
        settings.forge.api,
        repo,
        githubToken,
        takenOver ? issueWorkId?.split(":").at(-1) : undefined,
      ),
      token: githubToken,
      label: "GitHub",
    };
  const linear = linearFollowupTracker(
    settings,
    route,
    repo,
    githubToken,
    takenOver,
  );
  return {
    tracker: linear,
    token: linear.token,
    ...(issueWorkId ? { issueWorkId } : {}),
    prUrl: `${settings.forge.git}/${repo}/pull/`,
    label: "Linear",
  };
}

export type FollowupTracker = Omit<
  Tracker,
  "issue" | "close" | "comment" | "filed" | "file"
> & {
  readonly filed: (
    mark: string,
    sinceMs: number,
    signal?: AbortSignal,
  ) => Promise<ObservedWrite | undefined>;
  readonly incompleteFiling?: (
    mark: string,
    sinceMs: number,
    signal?: AbortSignal,
  ) => Promise<
    { readonly title: string; readonly description: string } | undefined
  >;
  /** Relate the filing that `incompleteFiling` found. It never files one. */
  readonly relateFiling?: (
    mark: string,
    signal?: AbortSignal,
  ) => Promise<Written>;
  readonly file: (
    title: string,
    body: string,
    mark: string,
    signal?: AbortSignal,
  ) => Promise<Written>;
  readonly comment: (
    number: string,
    body: string,
    mark: string,
  ) => Promise<Written>;
  readonly issue: (
    number: string,
    targetState?: string,
    signal?: AbortSignal,
  ) => Promise<{
    readonly isClosed: boolean;
    readonly inTargetState?: boolean;
    readonly revision: number;
    readonly targetState?: string;
    readonly issueKey?: string;
    readonly url?: string;
    readonly labels: readonly string[];
    readonly labelsIncomplete?: boolean;
    readonly body: string;
    readonly bodyIncomplete?: boolean;
  }>;
  readonly close: (
    number: string,
    targetState?: string,
    clearLabels?: readonly string[],
    signal?: AbortSignal,
    alreadyClosed?: boolean,
  ) => Promise<Written>;
};
