// Scope: which enrolled host an offer goes to. Each offer names one host, and
// the storage keeps one claimable offer and one open attempt per work, so two
// hosts never hold one work. A host is chosen only while its grant names the
// repository, it has connected with that grant and it reports usable capacity.
// With several hosts, it also needs free room for the work's stage and a
// recent feed request. An automatic offer gets a shorter window when another
// host could serve it.
import type { AllowedProviders, TestPostgres } from "@jig/protocol/contract";
import type { HostNeeds, RetryTurns } from "./retry-turns.ts";
import type { StoredEnrollment } from "../storage/enrollment-records.ts";
import type { HostStage } from "../storage/host-stages.ts";
import type { DeclineReason } from "../storage/offer-declines.ts";
import { type HostLoad, recentHostFeed } from "../storage/host-load.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import type { PlaceNotes } from "../storage/place-waits.ts";
import {
  grantedHosts,
  type InTurn,
  type issueWork,
  OFFER_MS,
} from "./issue-offers.ts";

/** Two normal feed polls, including time to read the issue and claim. */
const SHARED_OFFER_MS = 60_000;

/** Why no host was chosen, from the least to the most specific. */
export type NoHost =
  /** No dispatcher host is enrolled with a grant that has not ended. */
  | "no-host"
  /** No such host's grant names the repository. */
  | "outside-scope"
  /** Each host that may serve it has not connected with its present grant. */
  | "grant-unavailable"
  /** Each of those is too old for a pull request that was handed over, or for
   * work whose agent has to be told what a person answered. */
  | "hosts-outdated"
  /** Each host that may serve it has no free slot now, or no runner. */
  | "hosts-busy"
  /** No eligible host reports a runner permitted by the repository. */
  | "provider-not-allowed"
  | "test-postgres-unavailable";

/** What keeps the hosts from the work that could take it: each of them is
 * paused by a person, or one has no free slot. */
export type PlaceLack = "paused" | "waiting";

/** The declines that say nothing of the work itself. */
const PASSING: ReadonlySet<DeclineReason | undefined> = new Set([
  undefined,
  "no-capacity",
  "draining",
]);

export const NO_ALLOWED_RUNNER =
  "No runner allowed by dispatch.allowed_providers serves this work.";

/** Why pull request work waits that no connected host can take as it is. */
export const HOSTS_OUTDATED =
  "Every machine that serves this repository needs an update before it can take this.";

export const noTestPostgres = (major: number) =>
  `No eligible host provides PostgreSQL ${major} for this pickup.`;

export type HostChoice =
  | { readonly host: StoredEnrollment }
  | {
      readonly host?: undefined;
      readonly why: NoHost | DeclineReason;
      /** Set when a host could take the work if it had room. */
      readonly lacks?: PlaceLack;
    };

type Storage = Pick<
  RecoveredHubStorage,
  | "enrollments"
  | "hostLoads"
  | "feedAskedAt"
  | "expiredOfferTurns"
  | "declinedHosts"
  | "takesOverPulls"
  | "prechecksConflicts"
  | "carriesQuestions"
  | "hasAnswers"
>;

/** The hosts as they are now. An offer is chosen for in its own turn, since
 * another one may take the last free slot meanwhile. */
export function hostChoice(storage: Storage, nowMs: number) {
  const hosts = grantedHosts(storage.enrollments(), nowMs);
  const loads = storage.hostLoads(hosts);
  const several = hosts.length > 1;
  /** The slots kept for work that goes first, by the stage it takes. */
  const keptSlots = new Map<string, readonly HostStage[]>();

  const loadOf = (hostId: string): HostLoad =>
    loads.get(hostId) ?? {
      ready: false,
      isPaused: false,
      held: 0,
      running: 0,
      waiting: 0,
      stageRunning: { pickup: 0, repair: 0, followup: 0, review: 0 },
      stageWaiting: { pickup: 0, repair: 0, followup: 0, review: 0 },
      capacity: undefined,
    };
  const free = (host: StoredEnrollment, stage?: HostStage) => {
    const { capacity, held, running, waiting, stageRunning, stageWaiting } =
      loadOf(host.hostId);
    const enrolledFree = host.totalSlots - held;
    // Claims since the sample also use the reported room. A pause or a
    // completely exhausted host reports zero until its next update.
    const reportedFree =
      capacity?.usableSlots !== undefined
        ? capacity.usableSlots - running
        : capacity
          ? capacity.availableSlots -
            Math.max(0, held - capacity.activeAttempts)
          : Infinity;
    const kept = keptSlots.get(host.hostId) ?? [];
    const total = Math.min(enrolledFree, reportedFree) - waiting - kept.length;
    if (stage === undefined || capacity?.stageSlots === undefined) return total;
    const reported = capacity.stageSlots[stage];
    if (reported === undefined) return total;
    const stageFree =
      reported -
      (stageRunning[stage] ?? 0) -
      (stageWaiting[stage] ?? 0) -
      kept.filter((other) => other === stage).length;
    return Math.min(total, stageFree);
  };
  const servingRepo = (repo: string) =>
    hosts.filter(({ scope }) => scope.repositories.includes(repo));
  const present = ({ hostId }: StoredEnrollment, takenOver = false) =>
    (!several && !takenOver) ||
    recentHostFeed(storage.feedAskedAt(hostId), nowMs);

  const connectedFor = (
    host: StoredEnrollment,
    takenOver: boolean,
    stage: HostStage,
    precheck = false,
  ) =>
    loadOf(host.hostId).ready &&
    present(
      host,
      precheck || (takenOver && (stage === "repair" || stage === "review")),
    );

  /** Apply repository requirements before ranking the hosts with free slots. */
  function capableHosts(
    ready: readonly StoredEnrollment[],
    repo: string,
    stage: HostStage,
    allowedProviders?: AllowedProviders | null,
    testPostgres?: TestPostgres,
  ) {
    const permitted = allowedProviders
      ? ready.filter(({ hostId }) =>
          loadOf(hostId)
            .runnerProviderRoutes?.find((route) => route.repo === repo)
            ?.[stage].some((provider) => allowedProviders.includes(provider)),
        )
      : ready;
    if (!permitted.length) return { why: "provider-not-allowed" } as const;
    const equipped = testPostgres
      ? permitted.filter(({ hostId }) =>
          loadOf(hostId).testPostgresMajors?.includes(testPostgres.major),
        )
      : permitted;
    if (!equipped.length) return { why: "test-postgres-unavailable" } as const;
    return {
      hosts: equipped,
      restricted: Boolean(allowedProviders || testPostgres),
    };
  }

  /** The host for an offer in `repo` for `stage`, the one named by `prefer`
   * when it may take it, else the one with the most free room for that stage.
   * `takenOver` asks for one that carries on a pull request which was handed
   * over. The host named by `avoid` comes last: it gave the work back before
   * its agent started, so it takes it only when no other host can. */
  function pick(
    repo: string,
    prefer?: string,
    workId?: string,
    takenOver = false,
    stage: HostStage = "pickup",
    allowedProviders?: AllowedProviders | null,
    testPostgres?: TestPostgres,
    avoid?: string,
    conflictPrecheck = false,
  ): HostChoice {
    if (!hosts.length) return { why: "no-host" };
    const serving = servingRepo(repo);
    if (!serving.length) return { why: "outside-scope" };
    const connected = serving.filter((host) =>
      connectedFor(host, takenOver, stage, conflictPrecheck),
    );
    if (!connected.length) return { why: "grant-unavailable" };
    const answers = workId !== undefined && storage.hasAnswers(workId);
    const ready = connected.filter(
      ({ hostId, grantRevision }) =>
        (!takenOver || storage.takesOverPulls(hostId, grantRevision)) &&
        (!answers || storage.carriesQuestions(hostId, workId)) &&
        (!conflictPrecheck || storage.prechecksConflicts(hostId)),
    );
    if (!ready.length) return { why: "hosts-outdated" };
    const capability = capableHosts(
      ready,
      repo,
      stage,
      allowedProviders,
      testPostgres,
    );
    if (capability.why !== undefined) return { why: capability.why };
    const declined =
      workId === undefined
        ? undefined
        : storage.declinedHosts(
            workId,
            capability.restricted ? capability.hosts : serving,
          );
    const open = capability.hosts.filter(
      (host) =>
        !declined?.has(host.hostId) &&
        ((!several &&
          !loadOf(host.hostId).capacity &&
          !keptSlots.has(host.hostId)) ||
          free(host, stage) > 0),
    );
    const expired =
      workId !== undefined && open.length > 1
        ? storage.expiredOfferTurns(workId)
        : undefined;
    const turnOf = (host: StoredEnrollment) => expired?.get(host.hostId) ?? 0;
    const [host] = open.toSorted(
      (a, b) =>
        turnOf(a) - turnOf(b) ||
        Number(a.hostId === avoid) - Number(b.hostId === avoid) ||
        Number(b.hostId === prefer) - Number(a.hostId === prefer) ||
        free(b, stage) - free(a, stage) ||
        loadOf(a.hostId).held - loadOf(b.hostId).held ||
        a.hostId.localeCompare(b.hostId),
    );
    if (host) return { host };
    const lacks = lackOf(capability.hosts, declined);
    return {
      why: declined?.values().next().value ?? "hosts-busy",
      ...(lacks ? { lacks } : {}),
    };
  }

  /** Why none of these hosts has room. Undefined when each of them declined the
   * work for a reason of its own. */
  function lackOf(
    capable: readonly StoredEnrollment[],
    declined: ReadonlyMap<string, DeclineReason> | undefined,
  ): PlaceLack | undefined {
    const able = capable.filter(({ hostId }) =>
      PASSING.has(declined?.get(hostId)),
    );
    if (!able.length) return undefined;
    const arePaused = able.every(
      ({ hostId }) =>
        loadOf(hostId).isPaused || declined?.get(hostId) === "draining",
    );
    return arePaused ? "paused" : "waiting";
  }

  /** Leave the slot that this work could take now to it. */
  function keepSlot({
    repo,
    prefer,
    workId,
    takenOver,
    conflictPrecheck,
    stage = "pickup",
    allowedProviders,
    testPostgres,
    avoid,
  }: HostNeeds): void {
    const { host } = pick(
      repo,
      prefer,
      workId,
      takenOver,
      stage,
      allowedProviders,
      testPostgres,
      avoid,
      conflictPrecheck,
    );
    if (host)
      keptSlots.set(host.hostId, [
        ...(keptSlots.get(host.hostId) ?? []),
        stage,
      ]);
  }

  return {
    pick,
    keepSlot,
    lifetime: (repo: string) =>
      servingRepo(repo).length > 1 ? SHARED_OFFER_MS : OFFER_MS,
    /** The repositories that some host may be offered work in now. */
    servedRepositories(): ReadonlySet<string> {
      return new Set(
        hosts
          .filter((host) => loadOf(host.hostId).ready && present(host))
          .flatMap(({ scope }) => scope.repositories),
      );
    },
    /** A host that could claim is passed over until it asks for its feed.
     * That is no decision of the Hub, so whoever waits for it looks again. */
    awaited: hosts.some((host) => loadOf(host.hostId).ready && !present(host)),
  };
}

/** Keep a host policy refusal in Work even when a person requested the pickup. */
export async function choosePickupHost(
  storage: RecoveredHubStorage,
  repo: string,
  { work, source }: Pick<ReturnType<typeof issueWork>, "work" | "source">,
  watermark: number,
  nowMs: number,
  allowedProviders: AllowedProviders | null | undefined,
  testPostgres?: TestPostgres,
) {
  const chosen = hostChoice(storage, nowMs).pick(
    repo,
    undefined,
    work.workId,
    false,
    "pickup",
    allowedProviders,
    testPostgres,
  );
  if (chosen.host) return chosen;
  const reason =
    chosen.why === "provider-not-allowed"
      ? NO_ALLOWED_RUNNER
      : chosen.why === "test-postgres-unavailable" && testPostgres
        ? noTestPostgres(testPostgres.major)
        : undefined;
  if (reason)
    await storage.keepDispatchBaseRefusal(work, source, watermark, reason);
  return chosen;
}

export type HostChoices = ReturnType<typeof hostChoice>;

/** The host that the work would go to now, and why none could take it. With
 * `retries`, those that a person asked for go first. */
export function hostFor(
  {
    storage,
    clock,
  }: {
    readonly storage: Storage;
    readonly clock: { readonly wallMs: () => number };
  },
  needs: HostNeeds,
  retries?: RetryTurns,
): HostChoice & { readonly lifetimeMs: number } {
  const choices = hostChoice(storage, clock.wallMs());
  retries?.ahead(needs.workId).forEach(choices.keepSlot);
  const lifetimeMs = choices.lifetime(needs.repo);
  const chosen = choices.pick(
    needs.repo,
    needs.prefer,
    needs.workId,
    needs.takenOver,
    needs.stage,
    needs.allowedProviders,
    needs.testPostgres,
    needs.avoid,
    needs.conflictPrecheck,
  );
  return { ...chosen, lifetimeMs };
}

/** Choose a host for one offer and record the offer, in one turn, so that no
 * other offer takes the slot in between. With `retries`, those that a person
 * asked for go first. Reports why no host could take it or whether the offer
 * was recorded. Work that lacks only a place is named in `places`. */
export const offerToHost = (
  {
    storage,
    clock,
    inTurn,
  }: {
    readonly storage: Storage;
    readonly clock: { readonly wallMs: () => number };
    readonly inTurn: InTurn;
  },
  needs: HostNeeds,
  offer: (
    host: StoredEnrollment,
    lifetimeMs: number,
  ) => Promise<{ readonly ok: boolean }>,
  retries?: RetryTurns,
  places?: PlaceNotes,
): Promise<boolean | NoHost | DeclineReason> =>
  inTurn(async () => {
    const chosen = hostFor({ storage, clock }, needs, retries);
    const defers = retries?.defers(needs);
    // The place that is free is kept for a retry.
    const lacks = chosen.host ? defers && "waiting" : chosen.lacks;
    if (lacks) places?.[lacks].push(needs.workId);
    if (defers) return "hosts-busy";
    const result = chosen.host
      ? (await offer(chosen.host, chosen.lifetimeMs)).ok
      : chosen.why;
    retries?.tried(needs, result);
    return result;
  });
