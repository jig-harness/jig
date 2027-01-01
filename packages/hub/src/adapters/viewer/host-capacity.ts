// Scope: host rows as seen by one viewer, shared by Health and host.capacity.
import { createHash } from "node:crypto";
import { measurementReader } from "./measurement-reader.ts";
import { fleetAccess, holdsOn, hostAccess } from "../../core/viewer/access.ts";
import type {
  HostCapacityEntry,
  HostCapacityRequest,
} from "@jig/protocol/contract";
import { refuse, succeed, type ViewerAccess } from "../../core/viewer/ports.ts";
import { cleanHostName, isAddressHostName } from "../../storage/host-names.ts";
import type { RecoveredHubStorage } from "../../storage/index.ts";
import {
  ownerOf,
  sameGrant,
  sameViewer,
  viewerCursors,
  type CursorOwner,
} from "./cursor.ts";
import { isUnreadableRecord } from "../../storage/past-damage.ts";
import type { WorkRepository } from "../../storage/work-repositories.ts";
import type { BoundRepository } from "./work-rows.ts";

const STALE_MS = 120_000;
const PURPOSE = "host.capacity";
/** The most hosts one reply may list. */
const MAX_HOSTS = 200;
const NONE = {
  totalSlots: null,
  usedSlots: null,
  availableSlots: null,
} as const;

export interface FleetOptions {
  readonly storage: Pick<
    RecoveredHubStorage,
    | "enrollments"
    | "feedAskedAt"
    | "hostCapacityFacts"
    | "hostMetrics24h"
    | "hostReportedAt"
    | "quarantine"
    | "workItem"
  >;
  readonly repositories: readonly BoundRepository[];
  readonly cursorKey: Uint8Array;
  readonly recoveryEpoch: number;
  readonly now: () => number;
}

interface PageCursor {
  readonly owner: CursorOwner;
  readonly after: string;
  readonly watermark: number;
}

function displayName(hostId: string, label: string) {
  const name = cleanHostName(label);
  return name && !isAddressHostName(name)
    ? name
    : `Machine ${hostId.slice(0, 8)}`;
}

/** A dispatcher may report only what changed. Its feed requests show that it is
 * there, and its last report still holds. A Hub that just started has heard no
 * request yet, so its start counts as contact. */
const isRecent = (nowMs: number, ...contactsMs: readonly number[]) =>
  nowMs - Math.max(...contactsMs) <= STALE_MS;

function statusOf(
  startedAtMs: number,
  host: { status: string; boot: string },
  sample: ReturnType<RecoveredHubStorage["hostCapacityFacts"]>["sample"],
  askedAtMs: number,
  nowMs: number,
  quarantined: boolean,
): HostCapacityEntry["status"] {
  if (host.status === "revoked") return "revoked";
  if (
    sample?.boot !== host.boot ||
    !isRecent(nowMs, sample.seen, askedAtMs, startedAtMs)
  )
    return "offline";
  if (quarantined) return "quarantined";
  return sample.report.degraded ? "degraded" : "online";
}

/** Whether the host still calls. A paused or degraded one does. */
const isConnected = ({ status }: HostCapacityEntry): boolean =>
  status !== "offline" && status !== "revoked";

function capacityReason(
  boot: string,
  sample: ReturnType<RecoveredHubStorage["hostCapacityFacts"]>["sample"],
) {
  const limitedBy = sample?.boot === boot ? sample.report.limitedBy : undefined;
  return limitedBy === undefined ? {} : { limitedBy };
}

function runnerToolHolds(sample: Sample | undefined) {
  if (!sample) return [];
  const { report, seen } = sample;
  return (report.runnerToolHolds ?? []).map(({ scope, name, retryAtMs }) => {
    const remaining = Math.min(
      5 * 60_000,
      Math.max(0, retryAtMs - report.sampledAtMs),
    );
    return {
      dependency: `${scope}-tool:${name}`,
      state: "open" as const,
      opensUntilAtMs: seen + remaining,
    };
  });
}

/** The runners whose account the Hub refused. No time ends that. */
const payerHolds = (
  runners: ReadonlyMap<string, { readonly standIn: boolean }>,
) =>
  [...runners].map(([runner, { standIn }]) => ({
    dependency: `${standIn ? "stand-in" : "payer"}:${runner}`,
    state: "open" as const,
    opensUntilAtMs: null,
  }));

/** The protocol's limit for the name of a dependency. */
const MOST_NAMED = 128;

/** Name the work that a disk holds up. A long name ends with its digest. */
function diskHold(workId: string) {
  const name = `disk:${workId}`;
  if (name.length <= MOST_NAMED) return name;
  const digest = createHash("sha256").update(workId).digest("hex");
  return `${name.slice(0, MOST_NAMED - digest.length - 1)}:${digest}`;
}

/** The attempts whose finished work a host cannot keep, because its disk
 * refuses writes. `mayRead` leaves out the work that the viewer may not see. */
function diskHolds(
  sample: Sample | undefined,
  attempts: readonly { readonly work_id: string }[],
  mayRead: ReturnType<typeof readableWork>,
) {
  if (sample?.report.limitedBy !== "disk") return [];
  const named = new Set(
    (sample.report.unplacedWork ?? []).map(({ workId }) => workId),
  );
  return attempts
    .filter((attempt) => named.has(attempt.work_id) && mayRead(attempt))
    .map(({ work_id }) => ({
      dependency: diskHold(work_id),
      state: "open" as const,
      opensUntilAtMs: null,
    }));
}

/** How long a host's last day is kept. It moves slowly and takes a read of every
 * attempt in it, while a health summary is built for each page of a snapshot. */
const METRICS_MS = 60_000;
const MAX_METRICS = 1_000;

type Metrics = NonNullable<HostCapacityEntry["metrics24h"]>;

function lastDay({
  storage,
  repositories,
  now,
}: Pick<FleetOptions, "storage" | "repositories" | "now">) {
  const kept = new Map<string, { atMs: number; metrics: Metrics | null }>();
  return (access: ViewerAccess, hostId: string): Metrics | null => {
    const { principalId, grantRevision, scopeDigest } = access;
    const key = JSON.stringify([
      principalId,
      grantRevision,
      scopeDigest,
      hostId,
    ]);
    const nowMs = now();
    const prior = kept.get(key);
    if (prior && nowMs >= prior.atMs && nowMs - prior.atMs < METRICS_MS)
      return prior.metrics;
    const read = storage.hostMetrics24h(
      measurementReader(access, repositories),
      hostId,
    );
    const metrics = read.ok ? read.metrics : null;
    if (kept.size >= MAX_METRICS) kept.clear();
    kept.set(key, { atMs: nowMs, metrics });
    return metrics;
  };
}

type Sample = NonNullable<
  ReturnType<RecoveredHubStorage["hostCapacityFacts"]>["sample"]
>;

/** A viewer of part of the fleet's work is told only of the slots it fills. */
function slotsOf(
  enrolledSlots: number,
  report: Sample["report"] | undefined,
  all: boolean,
  activeAttemptCount: number,
) {
  if (!report) return NONE;
  const totalSlots = report.totalSlots ?? enrolledSlots;
  return {
    totalSlots,
    usedSlots: all ? report.activeAttempts : activeAttemptCount,
    availableSlots: all
      ? report.availableSlots
      : Math.max(0, totalSlots - activeAttemptCount),
  };
}

/** Whether work is in these repositories. The Hub reads the records of such work
 * only, so damaged work is in them, and it counts like any other. */
export function isWorkIn(
  storage: Pick<RecoveredHubStorage, "workItem">,
  workId: string,
  repositoryIds: readonly WorkRepository[],
): boolean {
  try {
    return storage.workItem(workId, repositoryIds) !== undefined;
  } catch (error) {
    if (!isUnreadableRecord(error)) throw error;
    return true;
  }
}

/** Which work of a machine this viewer may be told of, by its ID. The rest is
 * neither named nor counted. */
export function readableWork(
  storage: Pick<RecoveredHubStorage, "workItem">,
  repositories: readonly BoundRepository[],
  access: Pick<ViewerAccess, "repositories">,
) {
  const repoIds = repositories
    .filter(({ repoId }) => access.repositories.includes(repoId))
    .map(({ repositoryId }) => repositoryId);
  return ({ work_id }: { readonly work_id: string }): boolean =>
    isWorkIn(storage, work_id, repoIds);
}

/** Whether anything may begin, as Health says it. Evidence of a launch that
 * can't be read ends each decision to begin work, so nothing does begin. */
export function isQuarantined(
  storage: Pick<RecoveredHubStorage, "quarantine">,
): boolean {
  try {
    return storage.quarantine().active;
  } catch (error) {
    if (!isUnreadableRecord(error)) throw error;
    return true;
  }
}

export function createHostCapacity({
  storage,
  repositories,
  cursorKey,
  recoveryEpoch,
  now,
}: FleetOptions) {
  const cursors = viewerCursors(cursorKey);
  const startedAtMs = now();
  const metricsOf = lastDay({ storage, repositories, now });

  function hosts(viewer: ViewerAccess, after = "", limit = MAX_HOSTS) {
    const fleet = fleetAccess(viewer);
    if (!fleet) return { items: [], total: 0, rest: [] };
    const nowMs = now();
    const allowed = new Set(fleet.visibleHostIds);
    const visible = storage
      .enrollments()
      .filter(({ hostId }) => allowed.has(hostId));
    const quarantined = isQuarantined(storage);

    /** `access` is of the parts that show this machine, and of no other. */
    function row(
      host: (typeof visible)[number],
      access: ViewerAccess,
    ): HostCapacityEntry {
      const all = access.fleetScope === "all";
      const includesWork = all
        ? () => true
        : readableWork(storage, repositories, access);
      // The capability that opened this page says nothing about reading work.
      const mayRead = readableWork(storage, repositories, {
        repositories: access.repositories.filter((repoId) =>
          holdsOn(viewer, "work.read", repoId),
        ),
      });
      const { hostId, hostKind, boot } = host;
      const { label, sample, payerBarred, attempts, effects, ownerLeaseRepos } =
        storage.hostCapacityFacts(hostId, nowMs);
      const lastSeenAtMs = sample?.seen ?? 0;
      const report = sample?.report;
      const activeAttemptCount = Math.min(
        200,
        attempts.filter(includesWork).length,
      );
      const slotCounts = slotsOf(
        host.totalSlots,
        report,
        all,
        activeAttemptCount,
      );
      // The slots in use tell of all the host's work, also what is hidden here.
      const metrics24h = all ? metricsOf(access, hostId) : null;
      const fleetSample = all && sample?.boot === boot ? sample : undefined;
      const common = {
        hostId,
        displayName: displayName(hostId, label ?? host.label),
        status: statusOf(
          startedAtMs,
          host,
          sample,
          storage.feedAskedAt(hostId) ?? 0,
          nowMs,
          quarantined,
        ),
        lastSeenAtMs,
        incarnation: boot,
        packageSetStatus: "compatible" as const,
        ...capacityReason(boot, sample),
        ...(metrics24h ? { metrics24h } : {}),
        // A runner whose account may not pay is held: it has no limit to reset.
        accountWalls: (fleetSample?.report.accountWalls ?? []).filter(
          ({ provider }) => !payerBarred.has(provider),
        ),
        circuitBreakerStates: [
          ...(fleetSample ? payerHolds(payerBarred) : []),
          ...diskHolds(fleetSample, attempts, mayRead),
          ...runnerToolHolds(fleetSample),
        ].slice(0, 32),
        activeAttemptCount,
        unresolvedEffectCount: Math.min(
          1000,
          effects.filter(includesWork).length,
        ),
        // Fleet access shows every host, but no repository of another owner.
        ownerLeaseRepos: ownerLeaseRepos.filter((repo) =>
          access.repositories.includes(repo),
        ),
      };
      return hostKind === "shared"
        ? ({
            ...common,
            ...slotCounts,
            hostKind,
            ownership: all ? "fleet" : "team",
            ownerPrincipalId: null,
          } as HostCapacityEntry)
        : ({
            ...common,
            ...slotCounts,
            hostKind,
            ownership: "fleet",
          } as HostCapacityEntry);
    }

    const next = visible.filter(({ hostId }) => hostId > after);
    return {
      total: visible.length,
      items: next.slice(0, limit).flatMap((host) => {
        const access = hostAccess(fleet, host.hostId);
        return access ? [row(host, access)] : [];
      }),
      rest: next.slice(limit),
    };
  }

  /** What `isConnected` says of a host's row, without the cost of the row. */
  function isCalling(host: ReturnType<typeof hosts>["rest"][number]): boolean {
    if (host.status === "revoked") return false;
    const reportedAtMs = storage.hostReportedAt(host);
    return (
      reportedAtMs !== undefined &&
      isRecent(
        now(),
        reportedAtMs,
        storage.feedAskedAt(host.hostId) ?? 0,
        startedAtMs,
      )
    );
  }

  return {
    /** What Health says of the fleet: it counts all, and lists the first. The
     * feed asks at each wake, so only a listed host costs a whole row. */
    summary(access: ViewerAccess) {
      const { items, rest } = hosts(access);
      return {
        activeHosts:
          items.filter(isConnected).length + rest.filter(isCalling).length,
        hosts: items,
      };
    },
    page(
      { limit = 50, pageCursor }: HostCapacityRequest["payload"],
      access: ViewerAccess,
    ) {
      const owner = ownerOf(access, recoveryEpoch);
      const decoded = pageCursor
        ? cursors.open(PURPOSE, pageCursor)
        : undefined;
      const saved = decoded?.ok ? (decoded.value as PageCursor) : undefined;
      if (
        pageCursor &&
        (!saved ||
          !sameViewer(saved.owner, owner) ||
          saved.owner.epoch !== owner.epoch)
      )
        return refuse(
          "cursor-invalid",
          "No such machine page belongs to this viewer.",
        );
      if (saved && !sameGrant(saved.owner, owner))
        return refuse(
          "grant-changed",
          "The fleet grant changed between pages.",
        );
      const watermark = saved?.watermark ?? now();
      const { total, items: listed } = hosts(access, saved?.after, limit + 1);
      const items = listed.slice(0, limit);
      const after = items.at(-1)?.hostId ?? "";
      const hasMore = listed.length > limit;
      return succeed({
        items,
        page: {
          limit,
          totalEstimate: total,
          hasMore,
          watermarkRevision: watermark,
          nextCursor: hasMore
            ? cursors.seal(PURPOSE, {
                owner,
                after,
                watermark,
              } satisfies PageCursor)
            : null,
        },
      });
    },
  };
}
