// Scope: what the `dispatch` command and the evaluator share when they offer a
// GitHub issue: its identity as work, the hosts it can go to, the terms of the
// offer, and the one turn that keeps the two from undoing each other.
import type { AllowedProviders, TestPostgres } from "@jig/protocol/contract";
import { DEFAULT_HOLD_LABELS } from "@jig/protocol/hold-labels";
import {
  confirmsRepository,
  type TrackerBinding,
} from "../core/source-bindings/mode-record.ts";
import type { SourceSubject } from "../core/source-bindings/subjects.ts";
import {
  type GithubReader,
  type GithubRepository,
  issueTarget,
  type LabelledRepositories,
  type RouteRefusal,
  routeIssue,
  type SourceRefresher,
  type SourceScope,
} from "../intake/index.ts";
import type { NumberedIssue } from "../intake/linear-issue-number.ts";
import type { LinearStart } from "../intake/linear-pickup-label.ts";
import type { StoredEnrollment } from "../storage/enrollment-records.ts";
import {
  type ExclusiveTarget,
  type OfferTerms,
  type SourceItemView,
  trackerPartition,
} from "../storage/index.ts";
import { canonicalJson } from "../storage/records.ts";

export interface LinearTeamTarget {
  readonly teamId: string;
  /** Where every issue of the team goes, or the first of `labelled`. */
  readonly repository: GithubRepository;
  /** Set when the issue's labels choose among several repositories. */
  readonly labelled?: {
    readonly mapping: LabelledRepositories;
    readonly repositories: readonly GithubRepository[];
  };
  /** The configured key prefix of a Jira project, in upper case. It stays one
   * of the project's prefixes even after Jira renames the project. */
  readonly key?: string;
}

/** Every repository that the team's issues can go to. */
export const teamRepositories = ({
  repository,
  labelled,
}: LinearTeamTarget): readonly GithubRepository[] =>
  labelled?.repositories ?? [repository];

/** What the store last read of an issue's labels. */
type LabelView = Pick<SourceItemView, "labels" | "families">;

/** The repository of one issue of the team by its last read labels, and why it
 * is not offered there. */
export function teamRoute(
  { repository, labelled }: LinearTeamTarget,
  item: LabelView | undefined,
  confirmed?: ReadonlySet<string>,
): { readonly repository: GithubRepository; readonly refusal?: RouteRefusal } {
  if (!labelled) return { repository };
  const { issueLabels } = item?.families ?? {};
  // The item keeps its last known labels when a read could not see them all.
  const isWhole = !!issueLabels && issueLabels.coverage !== "unknown";
  const { repositoryId, refusal } = routeIssue(
    labelled.mapping,
    item && isWhole ? item.labels : null,
    confirmed,
  );
  return {
    repository:
      labelled.repositories.find(
        (known) => known.repositoryId === repositoryId,
      ) ?? repository,
    ...(refusal ? { refusal } : {}),
  };
}

export interface LinearIssueSource {
  readonly organizationId: string;
  readonly teams: readonly LinearTeamTarget[];
  /** An open Linear issue with this label is offered without a command. */
  readonly pickupLabel?: string | undefined;
  /** Whether Linear itself lets the issue start; undefined when unknown. */
  readonly startOf?: (
    teamId: string,
    issueId: string,
    signal: AbortSignal,
  ) => Promise<LinearStart | undefined>;
  /** Which issue of the team has this number; undefined when unknown. */
  readonly issueNumbered?: (
    teamId: string,
    number: number,
    signal: AbortSignal,
    prefix?: string,
    knownPrefix?: boolean,
  ) => Promise<NumberedIssue | undefined>;
  readonly labelIssue?: (
    teamId: string,
    issueId: string,
    write: boolean,
    signal: AbortSignal,
  ) => Promise<boolean>;
  /** Whether the tracker takes the Hub's token now. While it does not, what is
   * stored of its issues can be old, and none of them is offered. Unset for a
   * tracker that does not follow this. */
  readonly isReadable?: () => boolean;
  /** The Hub hears of a change only when it next lists the tracker, so its own
   * pickup reads each issue again right before it offers it. */
  readonly readsBeforeOffer?: true;
  /** The Hub writes nothing to this tracker, not even a label. */
  readonly readOnly?: true;
}

/** A tracker whose namespaces go to repositories: the teams of Linear, or the
 * projects of Jira. */
export type TrackerIssueSource = LinearIssueSource;

/** The governed access to the configured repositories and trackers. */
export interface IssueSource {
  readonly forgeId: string;
  readonly repositories: readonly GithubRepository[];
  readonly scope: SourceScope;
  readonly refresher: Pick<SourceRefresher, "refresh" | "refreshUnmoved"> &
    Partial<Pick<SourceRefresher, "confirm">>;
  readonly reader: Pick<
    GithubReader,
    | "base"
    | "knownBase"
    | "knownPriorities"
    | "holdLabels"
    | "holdLabelsObservedAtMs"
  > &
    Partial<Pick<GithubReader, "mergedPulls">>;
  /** An open issue with this label is offered without a command. */
  readonly pickupLabel?: string | undefined;
  /** Mapped Linear teams that offer work into the configured repositories. */
  readonly linear?: LinearIssueSource | undefined;
  /** Jira projects that offer work into the configured repositories. */
  readonly jira?: TrackerIssueSource | undefined;
}

type Trackers = Pick<IssueSource, "linear" | "jira">;

/** Every configured tracker beside GitHub. */
export const trackerSources = ({
  linear,
  jira,
}: Trackers): readonly TrackerIssueSource[] =>
  [linear, jira].filter((tracker) => tracker !== undefined);

export const trackerOf = (
  source: Trackers,
  instanceId: string | undefined,
): TrackerIssueSource | undefined =>
  trackerSources(source).find(
    ({ organizationId }) => organizationId === instanceId,
  );

/** Whether what is stored of a tracker's issues may lead to an offer now. */
export const isTrackerReadable = ({ isReadable }: TrackerIssueSource) =>
  isReadable?.() ?? true;

/** The same for the tracker of one work ID. Whoever writes an offer asks right
 * before it: a refusal can come in after the earlier checks. */
export function isWorkReadable(source: Trackers, workId: string): boolean {
  const tracker = trackerOf(source, workId.split(":")[1]);
  return !tracker || isTrackerReadable(tracker);
}

/** The label a person puts on an issue that nothing may start. */
export { HOLD_LABEL } from "../storage/retry.ts";
/** An offer waits this long for the host, which asks at least every 30 s. */
export const OFFER_MS = 600_000;

/** The repository as an offer and a grant name it. */
export const repoName = ({ owner, name }: GithubRepository) =>
  `${owner}/${name}`.toLowerCase();

async function readScopedBase(
  issueSource: IssueSource | undefined,
  repositoryId: string,
  scope: readonly string[],
) {
  const repository = issueSource?.repositories.find(
    (one) => one.repositoryId === repositoryId && scope.includes(repoName(one)),
  );
  if (!issueSource || !repository) return undefined;
  const base = await issueSource.reader.base(
    repository,
    AbortSignal.timeout(10_000),
  );
  return base.ok ? base.value : undefined;
}

/** Reads the parking policy only for a repository within the enrolled host's scope. */
export function githubParkingFor(issueSource: IssueSource | undefined) {
  return async (repositoryId: string, scope: readonly string[]) => {
    const base = await readScopedBase(issueSource, repositoryId, scope);
    if (!base?.githubParking || base.holdLabels === null) return undefined;
    const { githubParking, holdLabels } = base;
    const protectedLabels = [
      ...(holdLabels ?? DEFAULT_HOLD_LABELS),
      issueSource?.pickupLabel,
    ].map((label) => label?.toLowerCase());
    if (
      [githubParking.targetState, ...githubParking.removeLabels].some((label) =>
        protectedLabels.includes(label.toLowerCase()),
      )
    )
      return undefined;
    return githubParking;
  };
}

/** Reads the close label-removal policy only for a repository within the
 * enrolled host's scope, always keeping hold and pickup labels out. */
export function githubCloseLabelsFor(issueSource: IssueSource | undefined) {
  return async (repositoryId: string, scope: readonly string[]) => {
    const base = await readScopedBase(issueSource, repositoryId, scope);
    if (!base?.githubCloseLabels || base.holdLabels === null) return undefined;
    const { githubCloseLabels, holdLabels } = base;
    const protectedLabels = new Set(
      [...(holdLabels ?? DEFAULT_HOLD_LABELS), issueSource?.pickupLabel]
        .filter((label): label is string => typeof label === "string")
        .map((label) => label.toLowerCase()),
    );
    return githubCloseLabels.filter(
      (label) => !protectedLabels.has(label.toLowerCase()),
    );
  };
}

export const repositorySubject = (
  { forgeId }: Pick<IssueSource, "forgeId">,
  { ownerId, repositoryId }: GithubRepository,
): SourceSubject => ({
  kind: "repository",
  forgeId,
  ownerId,
  repoId: repositoryId,
});

export const trackerSubject = (
  organizationId: string,
  teamId: string,
): SourceSubject => ({
  kind: "tracker",
  trackerInstanceId: organizationId,
  trackerNamespace: teamId,
});

/** Whether a person confirmed the configured repository for the team, by stable ID. */
export function trackerBindingMatchesRepository(
  binding: TrackerBinding | undefined,
  forgeId: string,
  repository: Pick<GithubRepository, "ownerId" | "repositoryId">,
): boolean {
  return confirmsRepository(binding, {
    forgeId,
    ownerId: repository.ownerId,
    repoId: repository.repositoryId,
  });
}

/** One issue as the Hub's work. */
export function issueWork(
  forgeId: string,
  repositoryId: string,
  number: string,
) {
  return trackerIssueWork(forgeId, repositoryId, number, {
    sourceInstanceId: forgeId,
    repositoryId,
  });
}

/** One issue of any tracker as the Hub's work targeting `publishTo`. */
export function trackerIssueWork(
  sourceInstanceId: string,
  namespace: string,
  itemId: string,
  publishTo: {
    readonly sourceInstanceId: string;
    readonly repositoryId: string;
  },
) {
  const partition = trackerPartition(sourceInstanceId);
  const item = issueTarget(namespace, itemId);
  const exclusive: ExclusiveTarget = {
    kind: "tracker-assignment",
    sourceInstanceId,
    workspaceId: namespace,
    itemId,
  };
  return {
    source: { partition, target: item },
    work: {
      workId: `issue:${sourceInstanceId}:${namespace}:${itemId}`,
      target: canonicalJson([partition, item]),
      targets: [exclusive],
      publishTo,
    },
  };
}

/** The enrolled hosts whose grant has not ended. */
export const grantedHosts = (
  enrollments: readonly StoredEnrollment[],
  nowMs: number,
) =>
  enrollments.filter(
    ({ role, status, grantExpiresAtMs }) =>
      role === "dispatcher" && status === "active" && grantExpiresAtMs > nowMs,
  );

/** The offer of one issue to one host, resting on the read at `watermark`. */
export function pickupTerms(
  { source, work }: ReturnType<typeof issueWork>,
  { hostId, boot, grantRevision }: StoredEnrollment,
  offer: {
    readonly offerId: string;
    readonly watermark: number;
    readonly repo: string;
    readonly number: string;
    readonly baseSha: string;
    readonly baseBranch: string;
    readonly allowedProviders?: AllowedProviders | null | undefined;
    readonly testPostgres?: TestPostgres | undefined;
  },
): OfferTerms {
  const {
    offerId,
    watermark,
    repo,
    number,
    baseSha,
    baseBranch,
    allowedProviders,
    testPostgres,
  } = offer;
  return {
    ...work,
    offerId,
    evidenceRevision: watermark,
    inputs: [{ ...source, watermark }],
    hostId,
    boot,
    grantRevision,
    repo,
    actionKind: "pickup",
    ...(allowedProviders ? { allowedProviders } : {}),
    offered: {
      targetKind: "pickup",
      itemId: number,
      baseSha,
      baseBranch,
      ...(testPostgres ? { testPostgres } : {}),
    },
    lifetimeMs: OFFER_MS,
  };
}

export type InTurn = <Result>(run: () => Promise<Result>) => Promise<Result>;

/** One caller at a time, in the order they came. */
export function takeTurns(): InTurn {
  let last: Promise<unknown> = Promise.resolve();
  return (run) => {
    const turn = last.then(run);
    last = turn.catch(() => undefined);
    return turn;
  };
}
