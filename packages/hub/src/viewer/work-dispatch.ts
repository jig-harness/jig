// Scope: direct dashboard dispatch (`OP-VIEW-21`, POST /feed/work/dispatch).
// Authenticated browser sessions with `work.operate` reach the Hub's offer
// machinery directly without waiting on the five-minute GitHub listing. When
// the Hub already holds trusted up-to-date issue evidence and a known base
// commit, dispatch completes even with the Hub's GitHub read budget exhausted.
import type { WorkDispatchRequest } from "@jig/protocol/contract";
import type { HubClock } from "../core/clock.ts";
import { viewerValue } from "../identity/refusals.ts";
import { sessionOf } from "../identity/viewer-handlers.ts";
import type { ViewerSessions } from "../identity/viewer-sessions.ts";
import type { GithubRepository, ManagedBase } from "../intake/index.ts";
import {
  grantedHosts,
  type InTurn,
  type IssueSource,
  issueWork,
  pickupTerms,
  repoName,
  repositorySubject,
} from "../program/issue-offers.ts";
import { type RefusalCode, RequestRefusal } from "../server/refusal.ts";
import type { HubHandler, HubRequest } from "../server/types.ts";
import type { StoredEnrollment } from "../storage/enrollment-records.ts";
import type { RecoveredHubStorage } from "../storage/recovered.ts";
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

const DISPATCH_REFUSALS: Readonly<Record<string, RefusalCode>> = {
  "work-held": "work-stopped",
  "effect-forbidden": "effect-forbidden",
  "already-offered": "exclusivity-held",
  "already-claimed": "exclusivity-held",
  "publication-unsettled": "exclusivity-held",
  "attempt-closed": "attempt-closed",
  "work-completed": "attempt-closed",
  "already-published": "attempt-closed",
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

function mapDispatchRefusal(code: string): RequestRefusal {
  if (code === "busy") return new RequestRefusal("hub-busy", 1_000);
  return new RequestRefusal(
    DISPATCH_REFUSALS[code] ?? "dependency-unavailable",
  );
}

function onlyHost(
  enrollments: readonly StoredEnrollment[],
  repo: string,
  nowMs: number,
): StoredEnrollment {
  const [host, ...others] = grantedHosts(enrollments, nowMs).filter((item) =>
    item.scope.repositories.includes(repo),
  );
  if (!host || others.length > 0)
    throw new RequestRefusal("dependency-unavailable");
  return host;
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

async function resolveBase(
  hub: RecoveredHubStorage,
  source: IssueSource,
  repository: GithubRepository,
  signal: AbortSignal,
): Promise<ManagedBase> {
  const base = await source.reader.base(repository, signal);
  if (base.ok) return base.value;
  if (base.failure.code === "budget-exhausted") {
    const known =
      source.reader.knownBase?.(repository) ??
      hub.knownRepoBase(
        source.forgeId,
        repository.repositoryId,
        repository.baseBranch,
      );
    if (known) return known;
  }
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
) {
  return {
    status: 200,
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

export function workDispatchActions(
  options: WorkDispatchOptions,
): Readonly<Record<"work.dispatch", HubHandler>> {
  const { hub, viewers, clock, random, inTurn } = options;
  const currentSource = () =>
    typeof options.source === "function" ? options.source() : options.source;

  async function ensureFresh(
    source: IssueSource,
    target: { partition: string; target: string },
    signal: AbortSignal,
  ) {
    if (hub.readUpToDate(target)) return;
    const refreshed = await source.refresher.refresh(target, signal);
    if (refreshed.kind === "absent") throw new RequestRefusal("not-found");
    if (refreshed.kind === "refused") throw mapDispatchRefusal(refreshed.code);
    if (refreshed.kind === "unread") throw mapDispatchRefusal(refreshed.reason);
  }

  return {
    async "work.dispatch"(request) {
      const access = accessFor(request);
      await checkAuthority(hub, request.signal);
      viewerValue(viewers.verifyAccess(access));
      const message = request.message as WorkDispatchRequest;
      const source = currentSource();
      const parsed = source
        ? parseGitHubIssueWorkId(message.payload.workId, source.forgeId)
        : undefined;
      const repository = parsed
        ? source?.repositories.find(
            ({ repositoryId }) => repositoryId === parsed.repositoryId,
          )
        : undefined;
      if (!source || !parsed || !repository)
        throw new RequestRefusal("not-found");
      const repo = repoName(repository);
      if (!access.repositories.includes(repo))
        throw new RequestRefusal("not-found");

      return await inTurn(async () => {
        const replayed = hub.findViewerDispatchReplay(
          access.principalId,
          message,
        );
        if (replayed.kind === "conflict")
          throw new RequestRefusal("key-reused");
        if (replayed.kind === "prior") {
          if (!access.repositories.includes(replayed.repoId))
            throw new RequestRefusal("not-found");
          return replyRecorded(
            message.id,
            replayed.receipt,
            access,
            clock.wallMs(),
          );
        }
        if (hub.quarantine().active)
          throw new RequestRefusal("quarantine-active");
        const bound = await source.scope.check(
          repositorySubject(source, repository),
        );
        if (bound.kind === "outside") throw new RequestRefusal("not-found");
        if (bound.kind === "unavailable")
          throw new RequestRefusal("dependency-unavailable");
        const host = onlyHost(hub.enrollments(), repo, clock.wallMs());
        const issue = issueWork(
          source.forgeId,
          repository.repositoryId,
          parsed.number,
        );
        const free = hub.offerObstacle(issue.work);
        if (!free.ok) throw mapDispatchRefusal(free.code);
        const signal = AbortSignal.any([
          request.signal,
          AbortSignal.timeout(READ_MS),
        ]);
        await ensureFresh(source, issue.source, signal);
        const { watermark } = hub.captureSourceTarget(issue.source);
        if (watermark < 1) throw new RequestRefusal("not-found");
        const base = await resolveBase(hub, source, repository, signal);
        const offerId = random(16).toString("hex");
        const decision = await hub.dispatchViewerWork(
          {
            ...pickupTerms(issue, host, {
              offerId,
              watermark,
              repo,
              number: parsed.number,
              ...base,
            }),
            ...(source.pickupLabel ? { addedLabel: source.pickupLabel } : {}),
          },
          {
            message,
            access,
            signal: request.signal,
            verify: () => viewers.verifyAccess(access),
          },
        );
        if (!decision.ok) throw mapDispatchRefusal(decision.code);
        return replyRecorded(
          message.id,
          decision.receipt,
          access,
          clock.wallMs(),
        );
      });
    },
  };
}
