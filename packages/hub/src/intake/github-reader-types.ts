import type { ListedValues } from "../core/listed-values.ts";
import type { configuredReviewer } from "../core/reviewer-health.ts";
import type { Json } from "./values.ts";
import type {
  InvalidMergeability,
  MergeabilityRequest,
} from "./github-base-mergeability.ts";
import type { MergeabilityAnswer } from "../storage/base-mergeability.ts";
import type { AllowedProviders, TestPostgres } from "@jig/protocol/contract";
import type { GitHubParking } from "../../../../plugin/shared/tracker/github/parking.ts";
import type { TrackerLabels } from "../../../../plugin/shared/tracker-labels.ts";
import type { ListedIssue } from "../storage/source-listing.ts";
import type { SourceTarget } from "../storage/source-model.ts";
import type { FollowupThreads } from "./github-followup-threads.ts";
import type { PrioritiesFile } from "./github-priorities-record.ts";
import type { MergedPullPage } from "./github-merged-pulls.ts";
import type { HubMark } from "./github-hub-mark.ts";
import type { ReleaseInventory } from "./github-releases.ts";
import type { RepoIconResult } from "./github-repo-icon.ts";
import type {
  GovernedSource,
  ReadOutcome,
  SourceReader,
  TargetAnswer,
} from "./read.ts";

/** One repository this reader may ask about. Its IDs decide; its name only
 * addresses the query and may go out of date. */
export interface GithubRepository {
  readonly repositoryId: string;
  readonly ownerId: string;
  readonly owner: string;
  readonly name: string;
  readonly baseBranch?: string;
  /** The logins whose pull requests the Hub takes over once they need work. */
  readonly takeOverAuthors?: readonly string[];
}

export type GithubEpicChildren = (
  repositoryId: string,
  numbers: readonly number[],
  signal?: AbortSignal,
  timeoutMs?: number,
) => Promise<ReadOutcome<readonly Json[]>>;

export interface GithubReaderOptions extends GovernedSource {
  readonly forgeId: string;
  readonly readEpicChildFacts?: GithubEpicChildren;
  readonly repositories: readonly GithubRepository[];
  readonly comparisonFiles?: boolean;
  readonly budgetFor?: (repositoryId: string, priority: boolean) => string;
  readonly deliveryBudgetKey?: string;
  readonly tracksReadiness?: (repo: string, number: number) => boolean;
  /** Whether the Hub looks after the pull request of this work, or may do so,
   * although none of its attempts opened it. */
  readonly isTakenOver?: (workId: string) => boolean;
  /** Whether a delivery said that this target's pickup or hold label changed. */
  readonly relabelled?: (target: SourceTarget) => boolean;
  /** Observe the managed base policies, or a read that could not confirm them. */
  readonly onManagedBase?: (
    repository: GithubRepository,
    base: ManagedBase | null,
    observedAtMs: number,
  ) => Promise<void>;
  readonly onHubMark?: (mark: HubMark) => Promise<void>;
}

/** One page of the open issues of a repository, newest change first. */
export interface ListedIssues {
  readonly issues: readonly ListedIssue[];
  readonly next: string | null;
  /** Hold labels parsed from `.config/jig.yaml` on the base branch, or `null` when invalid. */
  readonly holdLabels?: readonly string[] | null;
  /** Start time of the read that observed `holdLabels`, for staleness fencing. */
  readonly holdLabelsObservedAtMs?: number;
}

/** The label roles and native types that mark an issue no pickup starts. */
export type PickupMarks = Pick<
  TrackerLabels,
  "epic" | "epicTypes" | "hitl" | "manualOps"
>;

/** What the configuration on a managed base says, from the last whole read of
 * it. A listing also reads the branch, but says none of this. */
export interface RepositoryPolicy {
  readonly pickupMarks: PickupMarks;
  readonly listed: ListedValues;
}

export interface ManagedBase {
  readonly reviewerPolicy?: NonNullable<
    ReturnType<typeof configuredReviewer>
  > | null;
  readonly allowedProviders?: AllowedProviders | null;
  readonly testPostgres?: TestPostgres;
  /** The managed branch authorizes changing these workflow labels to park an issue. */
  readonly githubParking?: GitHubParking;
  /** The managed branch authorizes removing these workflow labels when closing an issue. */
  readonly githubCloseLabels?: readonly string[];
  /** `issue_tracker.labels` on the managed branch, by the roles pickups read. */
  readonly pickupMarks?: PickupMarks;
  readonly baseBranch: string;
  readonly baseSha: string;
  /** Hold labels parsed from `.config/jig.yaml` on the base branch, or `null` when invalid. */
  readonly holdLabels?: readonly string[] | null;
  /** Start time of the read that observed `holdLabels`, for staleness fencing. */
  readonly holdLabelsObservedAtMs?: number;
}

export interface GithubReader extends SourceReader {
  readonly readEpicChildFacts: GithubEpicChildren;
  releaseInventory(
    repositoryId: string,
    signal?: AbortSignal,
  ): Promise<ReadOutcome<ReleaseInventory>>;

  mergedPulls(
    repositoryId: string,
    cursor: string | null,
    since: number,
    enabled: Readonly<Record<string, number>>,
    signal: AbortSignal,
  ): Promise<ReadOutcome<MergedPullPage>>;
  followupThreads(
    repositoryId: string,
    number: number,
    mergeSha: string,
    signal: AbortSignal,
  ): Promise<ReadOutcome<FollowupThreads | undefined>>;
  readPulls(
    repositoryId: string,
    targets: readonly SourceTarget[],
    signal?: AbortSignal,
  ): Promise<readonly ReadOutcome<TargetAnswer>[]>;
  readMergeability(
    requests: readonly MergeabilityRequest[],
    signal?: AbortSignal,
    onInvalid?: InvalidMergeability,
  ): Promise<ReadOutcome<readonly (readonly MergeabilityAnswer[])[]>>;
  openIssues(
    repositoryId: string,
    cursor: string | null,
    signal?: AbortSignal,
  ): Promise<ReadOutcome<ListedIssues>>;
  /** The name and tip of the managed or default branch. */
  base(
    repository: GithubRepository,
    signal?: AbortSignal,
  ): Promise<ReadOutcome<ManagedBase>>;
  /** The last verified managed or default branch observed for `repository`. */
  knownBase?(repository: GithubRepository): ManagedBase | undefined;
  /** The configuration in the last base that was read whole. */
  knownPolicy?(repository: GithubRepository): RepositoryPolicy | undefined;
  /** What the last full read of the managed branch says of who may do its work.
   * Undefined before one, and while its settings can't be honored. */
  knownSettings?(repository: GithubRepository): ManagedBase | undefined;
  /** The priorities record in the last answer that carried the base. */
  knownPriorities?(repository: GithubRepository): PrioritiesFile | undefined;
  /** The last verified hold labels observed for `repositoryId`, or `null` when invalid. */
  holdLabels?(repositoryId: string): readonly string[] | null | undefined;
  /** Start time of the read that populated `holdLabels(repositoryId)`. */
  holdLabelsObservedAtMs?(repositoryId: string): number | undefined;
  /** Read the repository's visual icon (`repository.icon` or conventional path). */
  repoIcon?(
    repositoryId: string,
    signal?: AbortSignal,
  ): Promise<ReadOutcome<RepoIconResult>>;
}
