// Scope: what the choice of a host for an offer reads of each enrolled host:
// whether it may claim with its present grant, the attempts it holds, the
// offers it may still claim, and the capacity its process reported when
// paused or passing over an exhausted runner. A host's feed requests are kept in memory only:
// they say who is there now, which a restart of the Hub cannot know anyway.
import type { HostStatusRequest } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import {
  first,
  type Queries,
  readQuery,
  safeInteger,
  storedInteger,
} from "./connection.ts";
import {
  readEnrollments,
  type StoredEnrollment,
} from "./enrollment-records.ts";
import {
  HOST_STAGES,
  type HostStage,
  openAttemptStages,
  stageOfAttempt,
} from "./host-stages.ts";
import { declinedHosts } from "./offer-declines.ts";
import { claimable, type PendingOffer } from "./offers.ts";
import { opensPull } from "./publication.ts";
import { hostGrantMatches, hostPartition, parseStoredJson } from "./records.ts";
import { repoProviderPolicy } from "./repo-provider-policy.ts";
import { RELEASED_BEFORE_START } from "./unstarted.ts";

export interface HostLoad {
  /** The host has connected with its present grant, so it may claim. */
  readonly ready: boolean;
  /** Its attempts that have not ended, a proposal waiting for its owner too. */
  readonly held: number;
  /** Its open attempts for which no proposal has been recorded. */
  readonly running: number;
  /** The offers to it that it may still claim. */
  readonly waiting: number;
  /** Its attempts for which no proposal has been recorded, by stage. */
  readonly stageRunning: Readonly<Record<HostStage, number>>;
  /** The offers to it that it may still claim, by stage. */
  readonly stageWaiting: Readonly<Record<HostStage, number>>;
  readonly runnerProviderRoutes?: StatusSample["runnerProviderRoutes"];
  readonly testPostgresMajors?: StatusSample["testPostgresMajors"];
  /** The usable slots of a present host, or its legacy degraded sample. */
  readonly capacity:
    | Pick<
        StatusSample,
        "availableSlots" | "activeAttempts" | "usableSlots" | "stageSlots"
      >
    | undefined;
  /** A person paused it, so it takes no work. An older host doesn't say so. */
  readonly isPaused: boolean;
}

/** What a paused host says that it is limited by: "draining" while the work it
 * holds still runs. */
const PAUSED: ReadonlySet<string | undefined> = new Set(["paused", "draining"]);

type Host = Pick<
  StoredEnrollment,
  "hostId" | "boot" | "grantRevision" | "grantExpiresAtMs"
>;

type StatusSample = HostStatusRequest["payload"];

/** How long a host's word holds without a newer one. */
export const PRESENT_MS = 120_000;

/** No host asking for so long means that none could: this Hub had no
 * connections, stood still, or its clock jumped. */
const STILL_MS = 60_000;
/** How long a host is silent before it counts as gone. An unnoticed standstill
 * still leaves it two full minutes in which it could have asked. */
export const GONE_MS = PRESENT_MS + STILL_MS;

/** A dispatcher asks for its feed at least every 30 seconds. */
export const recentHostFeed = (askedAtMs: number | undefined, nowMs: number) =>
  (askedAtMs ?? -Infinity) > nowMs - PRESENT_MS;

export type RepairServing = (
  db: Queries,
  repo: string,
  stage: HostStage | undefined,
  nowMs: number,
  /** Only a host that checks before a launch whether a conflict is real. */
  prechecks?: boolean,
) => boolean;

export type RepairHostsChanged = (
  fromMs: number,
  toMs: number,
) => ReadonlySet<string>;

export interface RepairPresence {
  readonly serves: RepairServing;
  readonly changedHosts: RepairHostsChanged;
}

export type RepairContact = Pick<
  ReturnType<typeof hostLoadOperations>,
  "feedAskedAt" | "takesOverPulls" | "prechecksConflicts" | "repairHostsChanged"
>;

/** Whether the host asked for work lately and carries on a taken-over pull. */
const isPresent = (
  contact: RepairContact,
  { hostId, grantRevision }: Host,
  nowMs: number,
  prechecks: boolean,
): boolean =>
  recentHostFeed(contact.feedAskedAt(hostId), nowMs) &&
  contact.takesOverPulls(hostId, grantRevision) &&
  (!prechecks || contact.prechecksConflicts(hostId));

/** A taken-over pull needs a recent feed from a host with a current grant and
 * the capability to carry it on. A temporarily full host can still serve it. */
export function repairPresence(contact: RepairContact): RepairPresence {
  return {
    serves: (db, repo, stage, nowMs, prechecks = false) => {
      const allowed = repoProviderPolicy(db, repo);
      if (allowed === "unread") return false;
      return readEnrollments(db).some(
        (host) =>
          host.role === "dispatcher" &&
          host.status === "active" &&
          host.scope.repositories.includes(repo.toLowerCase()) &&
          isPresent(contact, host, nowMs, prechecks) &&
          hostGrantMatches(db, "work", {
            hostId: host.hostId,
            boot: host.boot,
            grantRevision: host.grantRevision,
            nowMs,
          }) &&
          (stage === undefined ||
            allowed === null ||
            runsStage(db, host, repo, stage, allowed)),
      );
    },
    changedHosts: contact.repairHostsChanged,
  };
}

/** Whether the host's last status names a runner the policy allows for the
 * repository and stage. A full host still serves the round; only its routes
 * decide whether the scheduler can ever offer it. */
function runsStage(
  db: Queries,
  host: Host,
  repo: string,
  stage: HostStage,
  allowed: readonly string[],
): boolean {
  const route = latestStatus(db, host)?.payload.runnerProviderRoutes?.find(
    (candidate) => candidate.repo.toLowerCase() === repo.toLowerCase(),
  );
  return route?.[stage].some((provider) => allowed.includes(provider)) ?? false;
}

/** The newest status of the host's present process. */
export function latestStatus(db: Queries, { hostId, boot }: Host) {
  const row = first<{ details: string; observed_ms: bigint }>(
    db,
    sql`SELECT details,observed_ms FROM observation WHERE p=${hostPartition(hostId)}
      AND source='host-status' AND event_id=${boot}
      ORDER BY revision DESC LIMIT 1`,
  );
  if (!row) return undefined;
  const { payload } = parseStoredJson(row.details) as {
    payload?: StatusSample;
  };
  return (
    payload && {
      payload,
      receivedAtMs: storedInteger(row.observed_ms, "host status time"),
    }
  );
}

function reportedCapacity(
  status: ReturnType<typeof latestStatus>,
  nowMs: number,
  askedAtMs: number,
): HostLoad["capacity"] {
  if (!status) return undefined;
  const { availableSlots, activeAttempts, usableSlots, stageSlots, degraded } =
    status.payload;
  const contact = Math.max(askedAtMs, status.receivedAtMs);
  if (
    (usableSlots !== undefined || stageSlots !== undefined) &&
    nowMs - contact < PRESENT_MS
  )
    return {
      availableSlots,
      activeAttempts,
      ...(usableSlots === undefined ? {} : { usableSlots }),
      ...(stageSlots ? { stageSlots } : {}),
    };
  return degraded ? { availableSlots, activeAttempts } : undefined;
}

function loadOf(
  db: Queries,
  host: Host,
  nowMs: number,
  askedAtMs: number,
): HostLoad {
  const { hostId, boot, grantRevision } = host;
  const attempts = openAttemptStages(db, hostId);
  const status = latestStatus(db, host);
  const pending = db.all<PendingOffer>(
    sql`SELECT work_id,host_id,boot,grant_rev,payload FROM offer
      WHERE p='work' AND host_id=${hostId} AND status='pending' AND expires_ms>${nowMs}`,
  );
  const waiting = pending.filter((offer) => claimable(db, offer, nowMs));
  return {
    isPaused: PAUSED.has(status?.payload.limitedBy),
    ready: hostGrantMatches(db, "work", { hostId, boot, grantRevision, nowMs }),
    held: attempts.held,
    running: attempts.running,
    stageRunning: Object.fromEntries(
      HOST_STAGES.map((stage) => [stage, attempts.stages[stage].running]),
    ) as Record<HostStage, number>,
    waiting: waiting.length,
    stageWaiting: Object.fromEntries(
      HOST_STAGES.map((stage) => [
        stage,
        waiting.filter(
          (offer) => stageOfAttempt(offer.work_id, offer.payload) === stage,
        ).length,
      ]),
    ) as Record<HostStage, number>,
    runnerProviderRoutes: status?.payload.runnerProviderRoutes,
    testPostgresMajors: status?.payload.testPostgresMajors,
    capacity: reportedCapacity(status, nowMs, askedAtMs),
  };
}

export function hostLoadOperations(read: Queries, now: () => number) {
  const askedAt = new Map<string, number>();
  /** Since when hosts could ask without a break, and when one last did. */
  let openSinceMs = Infinity;
  let heardAtMs = -Infinity;
  const isUnbroken = (nowMs: number) =>
    nowMs >= heardAtMs && nowMs - heardAtMs <= STILL_MS;
  const takesOver = new Map<string, number>();
  const repairListeners = new Set<() => void>();
  const takeoverChangedAt = new Map<string, number>();
  const repairHostsChanged: RepairHostsChanged = (fromMs, toMs) => {
    const changed = new Set<string>();
    for (const [hostId, changedAtMs] of takeoverChangedAt) {
      const expiresAtMs = (askedAt.get(hostId) ?? -Infinity) + PRESENT_MS;
      // A host can contact the Hub in the same millisecond as the viewer read.
      const contacted = changedAtMs >= fromMs && changedAtMs <= toMs;
      const expired =
        takesOver.has(hostId) && expiresAtMs > fromMs && expiresAtMs <= toMs;
      if (contacted || expired) changed.add(hostId);
    }
    return changed;
  };
  const carries = new Set<string>();
  const carriesFollowups = new Set<string>();
  const prechecks = new Set<string>();
  const setFlag = (set: Set<string>, id: string, on: boolean) =>
    on ? set.add(id) : set.delete(id);
  let announced = 0;
  return {
    /** Each host's load, read at one moment. */
    hostLoads(hosts: readonly Host[]): ReadonlyMap<string, HostLoad> {
      return readQuery(() => {
        const nowMs = safeInteger(now(), "Hub clock");
        return new Map(
          hosts.map((host) => [
            host.hostId,
            loadOf(read, host, nowMs, askedAt.get(host.hostId) ?? 0),
          ]),
        );
      });
    },

    declinedHosts: (workId: string, hosts: readonly Host[]) =>
      readQuery(() =>
        declinedHosts(read, workId, hosts, safeInteger(now(), "Hub clock")),
      ),

    /** Expiry turns count pending or invalidated offers since the last claim. */
    expiredOfferTurns(workId: string): ReadonlyMap<string, number> {
      return readQuery(() => {
        const nowMs = safeInteger(now(), "Hub clock");
        const rows = read.all<{ host_id: string; evaluation: bigint }>(
          sql`SELECT host_id, MAX(evaluation) AS evaluation FROM offer
            WHERE p='work' AND work_id=${workId} AND status IN ('pending','invalidated')
              AND expires_ms <= ${nowMs} AND evaluation > COALESCE((
                SELECT MAX(evaluation) FROM offer
                WHERE p='work' AND work_id=${workId} AND status='claimed'
              ), 0)
            GROUP BY host_id`,
        );
        return new Map(
          rows.map(({ host_id, evaluation }) => [
            host_id,
            storedInteger(evaluation, "offer.evaluation", 1),
          ]),
        );
      });
    },

    /** The host of the work's latest attempt whose agent started, or of the
     * one that opened the pull request, which a round or follow-up of it
     * prefers. A host that gave the newest attempt back before its agent
     * started is preferred by none, so it keeps no other host out. */
    lastHostOf: (workId: string): string | undefined =>
      readQuery(
        () =>
          first<{ host_id: string }>(
            read,
            sql`SELECT host_id FROM (
                SELECT host_id,1 AS own,attempt_no FROM attempt AS a
                  WHERE p='work' AND work_id=${workId} AND NOT ${RELEASED_BEFORE_START}
                UNION ALL SELECT a.host_id,0,a.attempt_no FROM effect AS e
                  JOIN attempt AS a ON a.p=e.p AND a.work_id=e.work_id
                    AND a.attempt_no=e.attempt_no WHERE ${opensPull(read, workId)})
              WHERE host_id IS NOT (SELECT a.host_id FROM attempt AS a
                WHERE a.p='work' AND a.work_id=${workId} AND ${RELEASED_BEFORE_START}
                  AND a.attempt_no=(SELECT max(attempt_no) FROM attempt
                    WHERE p='work' AND work_id=${workId}))
              ORDER BY own DESC,attempt_no DESC LIMIT 1`,
          )?.host_id,
      ),

    /** The host that gave the work's newest attempt back before its agent
     * started, which the next offer of it tries last. */
    unstartedHostOf: (workId: string): string | undefined =>
      readQuery(
        () =>
          first<{ host_id: string }>(
            read,
            sql`SELECT a.host_id FROM attempt AS a
              WHERE a.p='work' AND a.work_id=${workId} AND ${RELEASED_BEFORE_START}
                AND a.attempt_no=(SELECT max(attempt_no) FROM attempt
                  WHERE p='work' AND work_id=${workId})`,
          )?.host_id,
      ),

    /** A host asked for its feed now, and said whether it carries on a pull
     * request that no attempt of this Hub opened, and questions for people,
     * those of follow-ups included. */
    feedAsked(
      hostId: string,
      takesOverPulls = false,
      carriesQuestions = false,
      grantRevision = 0,
      carriesFollowupQuestions = false,
      prechecksConflicts = false,
    ): void {
      const nowMs = safeInteger(now(), "Hub clock");
      const revision = takesOverPulls ? grantRevision : undefined;
      const changed = takesOver.get(hostId) !== revision;
      const precheckChanged = prechecks.has(hostId) !== prechecksConflicts;
      const wasPresent = recentHostFeed(askedAt.get(hostId), nowMs);
      if (!wasPresent || changed || precheckChanged) announced += 1;
      askedAt.set(hostId, nowMs);
      if (!isUnbroken(nowMs)) openSinceMs = nowMs;
      heardAtMs = nowMs;
      if (revision !== undefined) takesOver.set(hostId, revision);
      else takesOver.delete(hostId);
      setFlag(carries, hostId, carriesQuestions);
      setFlag(carriesFollowups, hostId, carriesFollowupQuestions);
      setFlag(prechecks, hostId, prechecksConflicts);
      if (changed || precheckChanged || (takesOverPulls && !wasPresent)) {
        takeoverChangedAt.set(hostId, nowMs);
        for (const wake of repairListeners) wake();
      }
    },

    onRepairHostChange(wake: () => void): () => void {
      repairListeners.add(wake);
      return () => repairListeners.delete(wake);
    },

    /** Grows when a host first asks this running Hub for its feed, and when it
     * changes what it takes over. That is no decision, yet it can give waiting
     * work its host. */
    hostsAnnounced: (): number => announced,

    /** Takeover service can change between two Work reads without a decision. */
    repairHostsChanged,

    /** Whether the host said so in its last feed request. An older host cannot
     * read such an offer, and says nothing. */
    takesOverPulls: (hostId: string, grantRevision: number): boolean =>
      takesOver.get(hostId) === grantRevision,

    /** Whether the host reads the answers of people to what this work asked,
     * by its last request. Of a pull request only the follow-up asks. */
    carriesQuestions: (hostId: string, workId: string): boolean =>
      (workId.startsWith("pull:") ? carriesFollowups : carries).has(hostId),

    /** Whether the host advertised pre-launch conflict checks in its last feed. */
    prechecksConflicts: (hostId: string): boolean => prechecks.has(hostId),

    /** When the host last asked for its feed since this Hub started. */
    feedAskedAt: (hostId: string): number | undefined => askedAt.get(hostId),

    /** Whether the host could have asked for its feed for `GONE_MS`, and did
     * not. */
    hasGone(hostId: string): boolean {
      const nowMs = safeInteger(now(), "Hub clock");
      const silentSinceMs = Math.max(openSinceMs, askedAt.get(hostId) ?? 0);
      return isUnbroken(nowMs) && nowMs - silentSinceMs >= GONE_MS;
    },
  };
}
