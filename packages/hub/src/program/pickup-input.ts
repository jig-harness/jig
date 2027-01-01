// Scope: what the stored state of the marked issues means to the eligibility
// evaluator, and what its answer means for the stored record. No reads and no
// writes here.
import {
  DEFAULT_HOLD_LABELS,
  matchedHoldLabel,
} from "@jig/protocol/hold-labels";
import { DEFAULT_TRACKER_LABELS } from "../../../../plugin/shared/tracker-labels.ts";
import type {
  EligibilityInput,
  EligibilityResult,
  RepoState,
  WaitingItem,
  WorkItemState,
} from "../core/eligibility/index.ts";
import {
  type GithubRepository,
  type ManagedBase,
  parseTarget,
  type RouteRefusal,
} from "../intake/index.ts";
import type { PickupMarks } from "../intake/github-reader-types.ts";
import {
  HubStorageError,
  type KeptPickup,
  type PickupIssue,
  type PickupWork,
  type RepoHoldLabels,
  type SourceItemView,
  trackerPartition,
} from "../storage/index.ts";
import { canonicalJson } from "../storage/records.ts";
import { checkTrackerQueue } from "../storage/viewer-dispatch.ts";
import type { PriorityOrder } from "./priorities.ts";
import {
  type IssueSource,
  issueWork,
  type LinearIssueSource,
  OFFER_MS,
  repoName,
  teamRoute,
  trackerIssueWork,
} from "./issue-offers.ts";

/** Stands for a base that was not read. An offer with it is never recorded. A
 * missing base would hide what else an issue waits for. */
export const UNREAD_BASE = "unread";

/** What the sources and the host's grant say, by repository and Linear team. */
export interface Answers {
  readonly served: ReadonlySet<GithubRepository>;
  /** The teams bound to this Hub, each with the repositories confirmed for it. */
  readonly servedTeams?: ReadonlyMap<string, ReadonlySet<string>>;
  readonly granted: ReadonlySet<GithubRepository>;
  readonly bases: ReadonlyMap<GithubRepository, ManagedBase | string>;
  readonly reviewerHolds?: ReadonlyMap<GithubRepository, string>;
  /** Stored hold labels per repository (`null` when invalid), used before `bases` is populated. */
  readonly holdLabels?: ReadonlyMap<GithubRepository, RepoHoldLabels>;
}

/** One resolved pickup issue with the names map that owns its partition. */
export interface PickupCandidate {
  readonly names: IssueNames;
  readonly issue: PickupIssue;
  /** Set for Linear and Jira issues so team-binding status can be checked separately. */
  readonly teamId?: string;
}

/** Whether a returned dispatch needs the tracker's queue check before pickup. */
export const isReturnedLinearDispatch = ({
  issue,
  teamId,
}: PickupCandidate): boolean =>
  issue.dispatched === true && teamId !== undefined;

/** The namespace and number of a stored issue name in its partition. */
function storedIssueName(partition: string, item: string) {
  const parsed = parseTarget({ partition, target: item });
  if (parsed?.kind !== "issue" || parsed.namespace === null)
    throw new HubStorageError("invalid-database", "invalid stored issue name");
  return { repositoryId: parsed.namespace, number: parsed.itemId };
}

/** An issue of the configured repositories, by its stored name. */
export function issueNames({
  forgeId,
  repositories,
}: Pick<IssueSource, "forgeId" | "repositories">) {
  const partition = trackerPartition(forgeId);
  const byId = new Map(repositories.map((r) => [r.repositoryId, r]));

  const nameOf = (item: string) => storedIssueName(partition, item);

  return {
    partition,
    nameOf,
    workIdOf(item: string): string {
      const { repositoryId, number } = nameOf(item);
      return issueWork(forgeId, repositoryId, number).work.workId;
    },
    /** Undefined for a repository that the configuration does not name. */
    find: (item: string): GithubRepository | undefined =>
      byId.get(nameOf(item).repositoryId),
    /** The issue as work, with its repository. */
    resolve({ item }: NamedIssue): ResolvedIssue {
      const { repositoryId, number } = nameOf(item);
      const repository = byId.get(repositoryId);
      if (!repository)
        throw new HubStorageError("invalid-database", "an unconfigured issue");
      return {
        repository,
        number,
        ...issueWork(forgeId, repositoryId, number),
      };
    },
  };
}

/** An issue as the store last read it. */
type NamedIssue = Pick<SourceItemView, "item" | "labels" | "families">;

type ResolvedIssue = ReturnType<typeof issueWork> & {
  readonly repository: GithubRepository;
  readonly number: string;
  /** Why its labels choose no repository. It is then offered nowhere. */
  readonly refusal?: RouteRefusal;
};

export type IssueNames = Omit<ReturnType<typeof issueNames>, "find"> & {
  /** The repository of an issue that is stored for `repositoryId`. */
  readonly find: (
    item: string,
    repositoryId?: string,
  ) => GithubRepository | undefined;
};

/** An issue of the configured Linear teams or Jira projects, by its stored name. */
export function linearIssueNames(
  forgeId: string,
  {
    organizationId,
    teams,
  }: Pick<LinearIssueSource, "organizationId" | "teams">,
): IssueNames {
  const partition = trackerPartition(organizationId);
  const byTeam = new Map(teams.map((team) => [team.teamId, team]));

  const nameOf = (item: string) => storedIssueName(partition, item);

  return {
    partition,
    nameOf,
    workIdOf(item: string): string {
      const { repositoryId: teamId, number } = nameOf(item);
      return `issue:${organizationId}:${teamId}:${number}`;
    },
    find(item, repositoryId) {
      const team = byTeam.get(nameOf(item).repositoryId);
      return team?.labelled
        ? team.labelled.repositories.find(
            (known) => known.repositoryId === repositoryId,
          )
        : team?.repository;
    },
    resolve(issue) {
      const { repositoryId: teamId, number } = nameOf(issue.item);
      const team = byTeam.get(teamId);
      if (!team)
        throw new HubStorageError("invalid-database", "an unconfigured issue");
      const { repository, refusal } = teamRoute(team, issue);
      return {
        repository,
        ...(refusal ? { refusal } : {}),
        number,
        ...trackerIssueWork(organizationId, teamId, number, {
          sourceInstanceId: forgeId,
          repositoryId: repository.repositoryId,
        }),
      };
    },
  };
}

/** Whether the last trusted read establishes the facts needed for pickup. */
function readyForPickup(candidate: PickupCandidate): boolean {
  const { current, item, ownClaimStands } = candidate.issue;
  return (
    current &&
    ["issueLabels", "blockedBy"].every(
      (name) => (item.families[name]?.coverage ?? "unknown") !== "unknown",
    ) &&
    (!isReturnedLinearDispatch(candidate) ||
      ownClaimStands === true ||
      !checkTrackerQueue(item))
  );
}

function holdsOf(
  base: ManagedBase | string | undefined,
  fallback: RepoHoldLabels | undefined,
): RepoHoldLabels {
  if (typeof base === "object" && base.holdLabels !== undefined)
    return base.holdLabels;
  return fallback !== undefined ? fallback : DEFAULT_HOLD_LABELS;
}

function holdOf(
  { item, hold }: PickupIssue,
  holdLabels: RepoHoldLabels,
): Pick<WorkItemState, "hold" | "holdUntilMs"> {
  const until =
    holdLabels === null || matchedHoldLabel(item.labels, holdLabels)
      ? null
      : hold?.untilMs;
  if (until === undefined) return {};
  return { hold: true, ...(until === null ? {} : { holdUntilMs: until }) };
}

const fold = (name: string) => name.trim().toLowerCase();

/** A native type the read could not see may be an epic's, wherever the
 * repository names epic types. */
const typeUnread = (
  { item }: PickupIssue,
  base: ManagedBase | string | undefined,
) =>
  item.issueTypeUnread === true &&
  typeof base === "object" &&
  (base.pickupMarks?.epicTypes.length ?? 0) > 0;

/** The mark that keeps an issue from every pickup, by the label roles on the
 * repository's managed base: an epic by its label or native type, the human-in-the-loop flag or
 * one of its facets, a manual operations step. */
function notForPickupOf(
  { item }: PickupIssue,
  base: ManagedBase | string | undefined,
): Pick<WorkItemState, "notForPickup"> {
  // The roles are the base's. Before it is read nothing is offered, and a
  // default role must not keep an issue from the read that names the real one.
  if (typeof base !== "object") return {};
  const marks: PickupMarks = base.pickupMarks ?? DEFAULT_TRACKER_LABELS;
  const named = (test: (label: string) => boolean) =>
    item.labels.find((label) => test(fold(label)));
  const hitl = fold(marks.hitl);
  const epicType =
    item.issueType !== undefined &&
    marks.epicTypes.some((type) => fold(type) === fold(item.issueType ?? ""))
      ? item.issueType
      : undefined;
  const found = (
    [
      ["epic", named((label) => label === fold(marks.epic)) ?? epicType],
      [
        "hitl",
        named((label) => label === hitl || label.startsWith(`${hitl}:`)),
      ],
      ["manual-ops", named((label) => label === fold(marks.manualOps))],
    ] as const
  ).find(([, label]) => label !== undefined);
  return found?.[1] === undefined
    ? {}
    : { notForPickup: { mark: found[0], label: found[1] } };
}

/** Whether these settings let a host pick the issue up. */
export const mayBePickedUp = (issue: PickupIssue, base: ManagedBase) =>
  !typeUnread(issue, base) && !notForPickupOf(issue, base).notForPickup;

/** What already happened to the issue as work. */
function progressOf(
  issue: PickupIssue,
): Pick<WorkItemState, "remainingAttempts" | "activeLease" | "pendingOffer"> {
  const { remaining, attempt, offer, watermark } = issue;
  return {
    ...(remaining === undefined ? {} : { remainingAttempts: remaining }),
    ...(attempt ? { activeLease: attempt } : {}),
    ...(offer
      ? {
          pendingOffer: {
            offerId: offer.offerId,
            evaluationGeneration: offer.evaluation,
            evidenceRevision: watermark,
            expiresAtMs: offer.expiresAtMs,
          },
        }
      : {}),
  };
}

function pickup(repo: string, workId: string, number: string) {
  // The evaluator fills the base in from the repository.
  const target = { targetKind: "pickup", itemId: number, baseSha: "" } as const;
  return {
    workId,
    repo,
    itemId: number,
    actionKind: "pickup",
    target,
  } as const;
}

function blockerId(
  names: IssueNames,
  { partition, item }: PickupIssue["blockers"][number],
): string {
  return partition === names.partition
    ? names.workIdOf(item)
    : canonicalJson([partition, item]);
}

/** The known dependencies of one issue. One counts once it is closed. The
 * evaluator looks for it beside the issue that waits, so one in another
 * repository is listed there too. */
const blockerItems = (
  names: IssueNames,
  repo: string,
  { blockers }: PickupIssue,
): readonly WorkItemState[] =>
  blockers
    .filter(({ state }) => state !== undefined)
    .map((blocker) => {
      const workId = blockerId(names, blocker);
      return {
        ...pickup(repo, workId, workId),
        state: blocker.state === "closed" ? "done" : "waiting",
        evidenceRevision: 1,
        evaluationGeneration: 0,
      };
    });

/** What the issue is ranked by. */
function rankOf(
  { item }: PickupIssue,
  repo: string,
  order: PriorityOrder | undefined,
) {
  const { priority, labels, issueKey } = item;
  return {
    ...(priority === null ? {} : { priority }),
    ...(issueKey === null ? {} : { issueKey }),
    labels,
    ...(order?.overall.enforce ? order.placeOf(item, repo) : undefined),
  };
}

export function eligibilityInput(
  candidates: readonly PickupCandidate[],
  work: Pick<PickupWork, "nowMs" | "quarantine" | "hostReady">,
  answers: Answers,
  order?: PriorityOrder,
): EligibilityInput {
  const blockers: WorkItemState[] = [];
  const items = new Map<string, WorkItemState>();
  const repos = new Map<GithubRepository, RepoState>();
  for (const candidate of candidates) {
    const { names, issue } = candidate;
    const { repository, number, work: own } = names.resolve(issue.item);
    const repo = repoName(repository);
    const base = answers.bases.get(repository);
    const holds = holdsOf(base, answers.holdLabels?.get(repository));
    items.set(canonicalJson([repo, issue.workId]), {
      ...pickup(repo, issue.workId, number),
      state:
        readyForPickup(candidate) && !typeUnread(issue, base)
          ? "ready"
          : "waiting",
      evidenceRevision: issue.watermark,
      evaluationGeneration: issue.evaluation,
      blockedBy: issue.blockers.map((b) => blockerId(names, b)),
      stopped: issue.stopped,
      ...notForPickupOf(issue, base),
      ...holdOf(issue, holds),
      ...progressOf(issue),
      ...rankOf(issue, repo, order),
      ...(issue.dispatched ? { dispatched: true } : {}),
      exclusiveTargets: own.targets,
    });
    blockers.push(...blockerItems(names, repo, issue));
    repos.set(repository, {
      repo,
      enrolled: answers.served.has(repository),
      coordinatorGranted: work.hostReady && answers.granted.has(repository),
      defaultBranchSha: typeof base === "object" ? base.baseSha : UNREAD_BASE,
      hold: answers.reviewerHolds?.has(repository) === true,
      ...(order ? { ranking: order.policyOf(repo) } : {}),
    });
  }
  // A marked issue stands for itself where another one waits for it.
  for (const blocker of blockers) {
    const key = canonicalJson([blocker.repo, blocker.workId]);
    if (!items.has(key)) items.set(key, blocker);
  }
  return {
    nowMs: work.nowMs,
    hubUp: !work.quarantine.active,
    repos: [...repos.values()],
    items: [...items.values()],
    overlapWaits: Object.fromEntries(
      candidates.flatMap(
        ({
          issue: {
            workId,
            record: { wait },
          },
        }) => (wait ? [[workId, wait]] : []),
      ),
    ),
    limits: { offerTtlMs: OFFER_MS },
    ...(order ? { hostRanking: order.overall } : {}),
  };
}

const waitsFor = ({ reasons }: WaitingItem, code: string) =>
  reasons.some((reason) => reason.code === code);

/** What an issue waits for when its Linear team is not bound to this Hub, or
 * its labels choose no repository that the team is bound for. */
export const unboundTeam = (workId: string, repo: string): WaitingItem => ({
  workId,
  repo,
  status: "blocked",
  reasons: [{ code: "not-enrolled" }],
  nextDeadlineMs: null,
});

/** What an issue waits for that only lacks the base of its repository. */
export const withoutBase = ({
  workId,
  repo,
}: Pick<WaitingItem, "workId" | "repo">): WaitingItem => ({
  workId,
  repo,
  status: "blocked",
  reasons: [{ code: "missing-base-sha" }],
  nextDeadlineMs: null,
});

/** What an issue waits for while no host that serves it has room for a pickup. */
export const withoutHost = ({
  workId,
  repo,
}: Pick<WaitingItem, "workId" | "repo">): WaitingItem => ({
  workId,
  repo,
  status: "waiting",
  reasons: [{ code: "capacity-limit", scope: "global", stage: "pickup" }],
  nextDeadlineMs: null,
});

/** Why a marked issue is held, for a person reading the queue. */
export function notForPickupText({ reasons }: WaitingItem): string | undefined {
  const reason = reasons.find(({ code }) => code === "not-for-pickup");
  if (reason?.code !== "not-for-pickup") return undefined;
  const { mark, label } = reason;
  switch (mark) {
    case "epic":
      return `Not offered: ${label} makes it an epic, delivered through its sub-issues.`;
    case "hitl":
      return `Not offered: ${label} marks it for a person to do.`;
    case "manual-ops":
      return `Not offered: ${label} marks a step a person performs outside the code.`;
  }
}

/** What to keep of an issue whose offer was refused. An empty record would say
 * that it is not up for pickup, and one that says more stays as it is. */
export function refusedPickup(
  issue: PickupIssue,
  isOffered: boolean,
): KeptPickup[] {
  const { workId, target, watermark, evaluation, record } = issue;
  const isEmpty = evaluation > 0 && Object.keys(record).length === 0;
  return isEmpty && !isOffered
    ? [
        {
          workId,
          target,
          watermark,
          evaluation,
          record: { offerRefused: true },
        },
      ]
    : [];
}

/** What to keep of an issue that is not offered now. An offer or an attempt
 * has its own row, so only the evaluator's mark on its own offer is kept. An
 * empty record would say that the issue is not up for pickup. */
export function keptPickup(
  issue: PickupIssue,
  item: WaitingItem,
  wait: EligibilityResult["nextWaits"][string] | undefined,
  baseRefusal?: string,
): KeptPickup {
  const { workId, target, watermark, evaluation, offer, record } = issue;
  const { status, reasons, nextDeadlineMs } = item;
  const own = offer && offer.offerId === record.offerId ? offer : undefined;
  const offered = own !== undefined && waitsFor(item, "pending-offer");
  const kept = { workId, target, watermark, evaluation };
  const waited = wait ? { wait } : {};
  if (offered) {
    const { pickupPosition } = record;
    return {
      ...kept,
      record: {
        ...waited,
        offerId: own.offerId,
        ...(pickupPosition === undefined ? {} : { pickupPosition }),
      },
    };
  }
  return {
    ...kept,
    record: waitsFor(item, "active-lease")
      ? { ...waited, ...(record.offerId ? { offerId: record.offerId } : {}) }
      : {
          ...waited,
          waiting: { status, reasons, nextDeadlineMs },
          ...(baseRefusal ? { baseRefusal } : {}),
        },
    ...(own ? { withdrawn: own.offerId } : {}),
  };
}
