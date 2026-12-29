// Scope: direct dashboard dispatch (`OP-VIEW-21`, POST /feed/work/dispatch).
// Authenticated browser sessions with `work.operate` reach the Hub's offer
// machinery directly without waiting on the five-minute GitHub listing. Each
// dispatch reads the base branch and its provider policy from GitHub. When that
// read fails, for example with the Hub's GitHub read budget exhausted, the Hub
// makes no offer, keeps the reason for Work and answers 503.
import { operatesOn } from "../core/viewer/access.ts";
import type { WorkDispatchRequest } from "@jig/protocol/contract";
import type { HubClock } from "../core/clock.ts";
import { viewerValue } from "../identity/refusals.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import {
  type GithubRepository,
  issueTarget,
  type ManagedBase,
  type RouteRefusal,
  routeRefusalText,
} from "../intake/index.ts";
import { UNREAD_PROVIDER_POLICY } from "../intake/github-provider-policy.ts";
import {
  choosePickupHost,
  type HostChoice,
  hostChoice,
} from "../program/host-choice.ts";
import {
  type InTurn,
  type IssueSource,
  isTrackerReadable,
  isWorkReadable,
  issueWork,
  pickupTerms,
  repoName,
  repositorySubject,
  teamRoute,
  trackerBindingMatchesRepository,
  trackerIssueWork,
  trackerOf,
  trackerSubject,
} from "../program/issue-offers.ts";
import { type RefusalCode, RequestRefusal } from "../server/refusal.ts";
import {
  asSentence,
  forViewer,
  obstacleOf,
  offerObstacleAfterReading,
  type OfferHub,
  passedPulls,
  pullReaderOf,
  type RefusalReader,
} from "./linked-pulls.ts";
import type { HubHandler, HubRequest } from "../server/types.ts";
import type { RecoveredHubStorage } from "../storage/recovered.ts";
import type { SourceItemView } from "../storage/source-model.ts";
import { canonicalJson, trackerPartition } from "../storage/records.ts";
import { sourceItemOf } from "../storage/work-id.ts";
import { checkAuthority } from "./recovery-authority.ts";

export interface WorkDispatchOptions {
  readonly hub: RecoveredHubStorage;
  readonly viewers: Pick<ViewerSessions, "verifyAccess">;
  readonly source: IssueSource | undefined | (() => IssueSource | undefined);
  readonly clock: Pick<HubClock, "wallMs">;
  readonly random: (size: number) => Buffer;
  readonly inTurn: InTurn;
}

const READ_MS = 10_000;

function parseGitHubIssueWorkId(
  workId: string,
  forgeId: string,
): { repositoryId: string; number: string } | undefined {
  const parts = workId.split(":");
  if (parts.length !== 4 || parts[0] !== "issue" || parts[1] !== forgeId)
    return undefined;
  const [, , repositoryId = "", number = ""] = parts;
  if (!/^[1-9]\d{0,127}$/.test(repositoryId) || !/^[1-9]\d{0,15}$/.test(number))
    return undefined;
  return { repositoryId, number };
}

export function dispatchTarget(
  workId: string,
  source: IssueSource,
  hub: Pick<RecoveredHubStorage, "sourceItem">,
) {
  const github = parseGitHubIssueWorkId(workId, source.forgeId);
  if (github) {
    const { repositoryId, number } = github;
    const repository = source.repositories.find(
      (repo) => repo.repositoryId === repositoryId,
    );
    return (
      repository && {
        repository,
        number,
        issue: issueWork(source.forgeId, repositoryId, number),
        label: source.pickupLabel,
        refusal: undefined,
        linear: undefined,
      }
    );
  }
  const [, workspace, teamId, issueId] = workId.split(":");
  const linear = trackerOf(source, workspace);
  if (
    !linear ||
    !workspace ||
    !teamId ||
    !issueId ||
    !sourceItemOf(workId) ||
    !workId.startsWith("issue:")
  )
    return undefined;
  const team = linear.teams.find((known) => known.teamId === teamId);
  if (!team) return undefined;
  const { repository, refusal } = teamRoute(
    team,
    team.labelled &&
      hub.sourceItem(trackerPartition(workspace), issueTarget(teamId, issueId)),
  );
  return {
    repository,
    number: issueId,
    issue: trackerIssueWork(workspace, teamId, issueId, {
      sourceInstanceId: source.forgeId,
      repositoryId: repository.repositoryId,
    }),
    label: linear.readOnly ? undefined : linear.pickupLabel,
    refusal,
    linear: {
      subject: trackerSubject(workspace, teamId),
      teamId,
      issueId,
      isRouted: team.labelled !== undefined,
      labelIssue: linear.labelIssue,
      startOf: linear.startOf,
      isReadable: () => isTrackerReadable(linear),
      readOnly: linear.readOnly,
    },
  };
}

type DispatchTarget = NonNullable<ReturnType<typeof dispatchTarget>>;

const routeRefused = (refusal: RouteRefusal) =>
  new RequestRefusal(
    "effect-forbidden",
    undefined,
    undefined,
    routeRefusalText(refusal),
  );

/** The target by the labels that the issue has now. Labels that changed since
 * the last read may name another repository, so it is read again first.
 * `requireVisible` refuses a repository that the reader may not see, before
 * anything is said of the labels that lead there. */
export async function routedTarget(
  hub: OfferHub & Pick<RecoveredHubStorage, "readUpToDate" | "sourceItem">,
  source: IssueSource,
  target: DispatchTarget,
  reader: RefusalReader,
  signal: AbortSignal,
  requireVisible: (repo: string) => void,
): Promise<DispatchTarget> {
  if (!target.linear?.isRouted) return target;
  const { work, source: read } = target.issue;
  // Reading it again would end an offer or an attempt that rests on it.
  const obstacle = await offerObstacleAfterReading(hub, reader, work, signal);
  if (obstacle) throw mapDispatchRefusal(obstacle.code, obstacle.reason);
  await ensureFresh(hub, source, read, signal);
  const routed = dispatchTarget(work.workId, source, hub);
  if (!routed) throw new RequestRefusal("not-found");
  requireVisible(repoName(routed.repository));
  if (routed.refusal) throw routeRefused(routed.refusal);
  return routed;
}

/** The target in the repository that it was dispatched in. Only labels can name
 * another one since. */
function dispatchedTarget(
  { repositories }: IssueSource,
  target: DispatchTarget,
  repo: string,
): DispatchTarget {
  const repository = (
    target.linear?.isRouted ? repositories : [target.repository]
  ).find((known) => repoName(known) === repo);
  if (!repository) throw new RequestRefusal("not-found");
  return { ...target, repository };
}

export async function boundTarget(
  source: IssueSource,
  { repository, linear }: DispatchTarget,
  signal?: AbortSignal,
) {
  const repo = await source.scope.check(
    repositorySubject(source, repository),
    true,
    signal,
  );
  requireServed(repo);
  if (!linear) return;
  const team = await source.scope.check(linear.subject, true, signal);
  requireServed(team);
  if (
    !trackerBindingMatchesRepository(
      team.trackerBinding,
      source.forgeId,
      repository,
    )
  )
    throw linear.isRouted
      ? routeRefused("repository-unconfirmed")
      : new RequestRefusal("not-found");
}

/** A person accepts an issue out of Triage before anyone starts it. The Hub's
 * evidence keeps Triage as a backlog, so Linear itself is asked. */
const START_REFUSALS = {
  triage: "effect-forbidden",
  taken: "exclusivity-held",
  closed: "attempt-closed",
} as const;

export async function requireStartable(
  { linear }: DispatchTarget,
  signal: AbortSignal,
) {
  if (!linear) return;
  const start = await linear.startOf?.(linear.teamId, linear.issueId, signal);
  // A tracker can answer for one issue and still refuse the Hub's other reads.
  if (start === undefined || !linear.isReadable())
    throw new RequestRefusal("dependency-unavailable");
  if (start !== "ready") throw new RequestRefusal(START_REFUSALS[start]);
}

function requireServed<
  T extends Awaited<ReturnType<IssueSource["scope"]["check"]>>,
>(answer: T): asserts answer is Extract<T, { kind: "served" }> {
  if (answer.kind === "outside") throw new RequestRefusal("not-found");
  if (answer.kind === "unavailable")
    throw new RequestRefusal("dependency-unavailable");
}

export async function labelLinear(
  target: DispatchTarget,
  write: boolean,
  signal: AbortSignal,
): Promise<"confirmed" | "unconfirmed" | undefined> {
  const { linear } = target;
  if (!linear || linear.readOnly) return undefined;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(2_000)]);
  try {
    return (await linear.labelIssue?.(
      linear.teamId,
      linear.issueId,
      write,
      deadline,
    ))
      ? "confirmed"
      : "unconfirmed";
  } catch {
    // The durable offer succeeded. Changing the reply to a refusal would
    // invite a second dispatch under a new key.
    return "unconfirmed";
  }
}

const DISPATCH_REFUSALS: Readonly<Record<string, RefusalCode>> = {
  "work-held": "work-stopped",
  "reviewer-silent": "dependency-unavailable",
  "effect-forbidden": "effect-forbidden",
  "already-offered": "exclusivity-held",
  "already-claimed": "exclusivity-held",
  "publication-unsettled": "exclusivity-held",
  "attempt-closed": "attempt-closed",
  "work-completed": "attempt-closed",
  "already-published": "attempt-closed",
  "pull-open": "exclusivity-held",
  "attempts-exhausted": "budget-exhausted",
  "stale-revision": "stale-revision",
  "stale-evidence": "stale-revision",
  "key-reused": "key-reused",
  "quarantine-active": "quarantine-active",
  "not-found": "not-found",
  "not-bound": "not-found",
  "outside-scope": "outside-scope",
  "grant-stale": "grant-stale",
  "deadline-passed": "deadline-passed",
  "recovery-paused": "recovery-paused",
};

export const DISPATCH_HELD_REASON =
  "The issue is held or stopped. A person can list its holds with jig hub work show and lift one with jig hub work release --hold. If the hold comes from related work, release it there. If a tracker label holds the issue, remove it in the tracker. Then dispatch again.";

/** `reason` is what a person reads, where the code alone says too little. */
export function mapDispatchRefusal(
  code: string,
  reason?: string,
): RequestRefusal {
  if (code === "busy")
    return new RequestRefusal(
      "hub-busy",
      1_000,
      undefined,
      reason && asSentence(reason),
    );
  return new RequestRefusal(
    DISPATCH_REFUSALS[code] ?? "dependency-unavailable",
    undefined,
    undefined,
    code === "work-held"
      ? DISPATCH_HELD_REASON
      : code === "reviewer-silent"
        ? "The repository’s reviewer is silent. Work resumes after it reports."
        : reason && asSentence(reason),
  );
}

/** Read the issue again unless the Hub's evidence of it is up to date. */
export async function ensureFresh(
  hub: Pick<RecoveredHubStorage, "readUpToDate">,
  source: IssueSource,
  target: { partition: string; target: string },
  signal: AbortSignal,
) {
  if (hub.readUpToDate(target)) return;
  const refreshed = await source.refresher.refresh(target, signal, "pickup");
  if (refreshed.kind === "absent") throw new RequestRefusal("not-found");
  if (refreshed.kind === "refused") throw mapDispatchRefusal(refreshed.code);
  if (refreshed.kind === "unread") throw mapDispatchRefusal(refreshed.reason);
}

function accessFor(request: HubRequest) {
  const proof = request.listener === "feed" ? "front" : "session";
  const { access } = sessionOf(request);
  if (
    request.principal.kind !== proof ||
    access.audience !== "browser" ||
    access.principalKind !== "human" ||
    (proof === "session" && !access.sessionHash) ||
    !access.capabilities.includes("work.operate") ||
    !access.capabilities.includes("work.read")
  )
    throw new RequestRefusal("outside-scope");
  return access;
}

export function requireDispatchHost({ host }: HostChoice) {
  if (!host) throw new RequestRefusal("dependency-unavailable");
  return host;
}

export async function resolveBase(
  hub: RecoveredHubStorage,
  source: IssueSource,
  repository: GithubRepository,
  signal: AbortSignal,
  nowMs: number,
  waiting: Pick<DispatchTarget, "issue"> & { readonly watermark: number },
): Promise<ManagedBase> {
  const base = await source.reader.base(repository, signal);
  if (base.ok) return base.value;
  if (source.reader.holdLabels?.(repository.repositoryId) === null)
    await hub.recordRepoHoldLabels(
      repository.repositoryId,
      null,
      source.reader.holdLabelsObservedAtMs?.(repository.repositoryId) ?? nowMs,
    );
  await hub.keepDispatchBaseRefusal(
    waiting.issue.work,
    waiting.issue.source,
    waiting.watermark,
    base.failure.cause ?? UNREAD_PROVIDER_POLICY,
  );
  throw new RequestRefusal("dependency-unavailable");
}

function replyRecorded(
  replyTo: string,
  receipt: {
    readonly requestId: string;
    readonly requestRevision: number;
    readonly state: "applied";
    readonly recordedAtMs: number;
  },
  access: ReturnType<typeof accessFor>,
  nowMs: number,
  linearPickupLabel: "confirmed" | "unconfirmed" | undefined,
  unreadPulls: string | undefined,
) {
  return {
    status: 200,
    ...(unreadPulls ? { unreadPulls } : {}),
    ...(linearPickupLabel ? { linearPickupLabel } : {}),
    message: {
      kind: "request.recorded" as const,
      v: 1 as const,
      id: crypto.randomUUID(),
      replyTo,
      payload: {
        ...receipt,
        grantRevision: access.grantRevision,
        grantExpiresAtMs: access.grantExpiresAtMs,
        serverTimeMs: nowMs,
      },
    },
  };
}

/** The revision that the person's page would show now. The dispatch reads the
 * issue itself, which moves the revision also when nothing changed. */
function revisionNow(
  asked: number,
  shown: SourceItemView | undefined,
  read: SourceItemView | undefined,
): number {
  const facts = (item: SourceItemView) =>
    canonicalJson({ ...item, evidenceRevision: 0, families: {} });
  return shown?.evidenceRevision === asked &&
    read &&
    facts(shown) === facts(read)
    ? read.evidenceRevision
    : asked;
}

export function workDispatchActions(
  options: WorkDispatchOptions,
): Readonly<Record<"work.dispatch", HubHandler>> {
  const { hub, viewers, clock, random, inTurn } = options;
  const currentSource = () =>
    typeof options.source === "function" ? options.source() : options.source;

  return {
    async "work.dispatch"(request) {
      const access = accessFor(request);
      await checkAuthority(hub, request.signal);
      viewerValue(viewers.verifyAccess(access));
      const message = request.message as WorkDispatchRequest;
      const source = currentSource();
      const known =
        source && dispatchTarget(message.payload.workId, source, hub);
      if (!source || !known) throw new RequestRefusal("not-found");
      const requireVisible = (repo: string) => {
        if (!operatesOn(access, repo)) throw new RequestRefusal("not-found");
      };
      // A repeated request for a routed issue is judged by the repository of its
      // dispatch, which the labels may have left since.
      if (!known.linear?.isRouted) requireVisible(repoName(known.repository));

      return await inTurn(async () => {
        const reader = forViewer(
          pullReaderOf(source),
          access,
          viewers.verifyAccess,
        );
        const replayed = hub.findViewerDispatchReplay(
          access.principalId,
          message,
        );
        if (replayed.kind === "conflict")
          throw new RequestRefusal("key-reused");
        if (replayed.kind === "prior") {
          requireVisible(replayed.repoId);
          const dispatched = dispatchedTarget(source, known, replayed.repoId);
          if (dispatched.linear) await boundTarget(source, dispatched);
          return replyRecorded(
            message.id,
            replayed.receipt,
            access,
            clock.wallMs(),
            await labelLinear(known, false, request.signal),
            passedPulls(hub, reader, known.issue.work.workId),
          );
        }
        requireVisible(repoName(known.repository));
        if (hub.quarantine().active)
          throw new RequestRefusal("quarantine-active");
        // Before the open offer or attempt is refused: the page did not show it.
        if (hub.attemptUnseen(known.issue.work.workId, message.payload.attempt))
          throw new RequestRefusal("stale-revision");
        const signal = AbortSignal.any([
          request.signal,
          AbortSignal.timeout(READ_MS),
        ]);
        const target = await routedTarget(
          hub,
          source,
          known,
          reader,
          signal,
          requireVisible,
        );
        const { repository, number, issue, label } = target;
        const repo = repoName(repository);
        requireVisible(repo);
        await boundTarget(source, target);
        const item = () =>
          hub.sourceItem(issue.source.partition, issue.source.target);
        const shown = item();
        const obstacle = await offerObstacleAfterReading(
          hub,
          reader,
          issue.work,
          signal,
        );
        if (obstacle) throw mapDispatchRefusal(obstacle.code, obstacle.reason);
        const expectedEvidenceRevision = revisionNow(
          message.payload.expectedEvidenceRevision,
          shown,
          item(),
        );
        requireDispatchHost(
          hostChoice(hub, clock.wallMs()).pick(
            repo,
            undefined,
            issue.work.workId,
          ),
        );
        await ensureFresh(hub, source, issue.source, signal);
        await requireStartable(target, signal);
        const { watermark } = hub.captureSourceTarget(issue.source);
        if (watermark < 1) throw new RequestRefusal("not-found");
        const base = await resolveBase(
          hub,
          source,
          repository,
          signal,
          clock.wallMs(),
          { issue, watermark },
        );
        const host = requireDispatchHost(
          await choosePickupHost(
            hub,
            repo,
            issue,
            watermark,
            clock.wallMs(),
            base.allowedProviders,
            base.testPostgres,
          ),
        );
        if (base.holdLabels !== undefined)
          await hub.recordRepoHoldLabels(
            repository.repositoryId,
            base.holdLabels,
            base.holdLabelsObservedAtMs ?? clock.wallMs(),
          );
        if (!isWorkReadable(source, issue.work.workId))
          throw new RequestRefusal("dependency-unavailable");
        const offerId = random(16).toString("hex");
        const decision = await hub.dispatchViewerWork(
          {
            ...pickupTerms(issue, host, {
              offerId,
              watermark,
              repo,
              number,
              ...base,
            }),
            ...(label ? { addedLabel: label } : {}),
          },
          {
            message,
            expectedEvidenceRevision,
            access,
            signal: request.signal,
            verify: () => viewers.verifyAccess(access),
          },
        );
        if (!decision.ok) {
          const { code, reason } = obstacleOf(
            decision.code,
            hub,
            reader,
            issue.work.workId,
          );
          throw mapDispatchRefusal(code, reason);
        }
        return replyRecorded(
          message.id,
          decision.receipt,
          access,
          clock.wallMs(),
          await labelLinear(
            target,
            viewers.verifyAccess(access).ok,
            request.signal,
          ),
          passedPulls(hub, reader, issue.work.workId),
        );
      });
    },
  };
}
