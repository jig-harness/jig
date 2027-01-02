// Scope: what this host tells the Hub of itself between attempts (OP-HOST-03):
// its slots, and the runners it passes over. The newest sample replaces the
// ones before it, so only that one is sent until it arrives.
import {
  accountWallReason,
  type HostStatusRequest,
} from "@jig/protocol/contract";
import { HubRefusal } from "@jig/protocol/enrollment-failure";
import type { HostPorts } from "./attempt.ts";
import type { DiskWaits } from "./disk-waits.ts";
import { mayAnswerLater } from "./hub.ts";
import { pause } from "./lease.ts";
import { providerRoutes } from "./provider-routes.ts";
import type { Runners, Skip } from "./runners.ts";
import { noStageSlots, type Seats } from "./seats.ts";
import { availableTestPostgres } from "./test-postgres.ts";

const RETRY_MS = 5_000;
const REPORT_MS = 30_000;
/** As many as one sample may name. */
const MOST_UNPLACED = 32;
type Sample = HostStatusRequest["payload"];

/** A grant that is just changing passes. Without another try the Hub would go
 * on with the last sample, maybe that of a pause that is over. */
const mayPass = (error: unknown) =>
  mayAnswerLater(error) ||
  (error instanceof HubRefusal && error.code === "grant-stale");

function toolStatus(
  holds: ReturnType<Runners["toolHolds"]>,
  limitedBy?: string,
) {
  if (!holds.length) return {};
  return {
    runnerToolHolds: holds.slice(0, 32),
    degraded: true,
    ...(limitedBy === "accounts" ? { limitedBy: "coding-tools" } : {}),
  };
}

export function statusReport(
  {
    hub,
    clock,
    log,
    config,
  }: Pick<HostPorts, "hub" | "clock" | "log" | "config">,
  seats: Pick<Seats, "counts"> & {
    readonly capacity: () => Omit<ReturnType<Seats["capacity"]>, "stageSlots"> &
      Partial<Pick<ReturnType<Seats["capacity"]>, "stageSlots">>;
  } & Partial<Pick<Seats, "stageSlots">>,
  ending: AbortSignal,
  budgets?: {
    accounts: Runners["accountBudgets"];
    blockedUntil: () => number | undefined;
    toolHolds?: Runners["toolHolds"];
    diskWaits?: DiskWaits["waiting"];
  },
) {
  let paused = config.isPaused();
  let skipped: readonly Skip[] = [];
  /** Why no runner takes an offer, by its work, the newest last. */
  const unplaced = new Map<
    string,
    { reason: string; accounts?: readonly string[] }
  >();
  const waits = new Map<string, number>();
  let hasNews = false;
  let seq = 0;
  let settingsRevision = 0;
  let harnessProvidesPostgres = false;
  /** What the Hub holds, or nothing while that is not known. */
  let reported: string | undefined;
  let sentAtMs = 0;
  let legacyReported = false;
  let sending: Promise<void> | undefined;
  const toolHolds = budgets?.toolHolds ?? (() => []);

  function activeWaits() {
    const nowMs = clock.now();
    const limited = new Set(
      skipped
        .filter(({ why, untilMs }) => why === "limit" && untilMs > nowMs)
        .map(({ runner }) => runner),
    );
    return [...waits].flatMap(([workId, untilMs]) => {
      const accounts = unplaced.get(workId)?.accounts;
      return untilMs > nowMs &&
        (!accounts?.length || accounts.every((name) => limited.has(name)))
        ? [{ workId, untilMs }]
        : [];
    });
  }

  function stoppedCapacity(isDiskFull: boolean, isDraining: boolean) {
    const draining = isDraining ? "draining" : "paused";
    return {
      availableSlots: 0,
      usableSlots: 0,
      limitedBy: isDiskFull ? "disk" : draining,
      ...(seats.stageSlots === undefined ? {} : { stageSlots: noStageSlots() }),
    };
  }

  function unplacedWork(
    diskWaits: ReturnType<DiskWaits["waiting"]>,
    accountWalls: NonNullable<Sample["accountWalls"]>,
  ): Pick<Sample, "unplacedWork"> {
    if (!diskWaits.length && !unplaced.size) return {};
    return {
      unplacedWork: [
        // Its host holds the finished work, so these are named first.
        ...diskWaits.map(({ workId, code }) => ({
          workId,
          reason: `The disk refuses to keep its result (${code})`,
        })),
        ...[...unplaced].map(([workId, { reason, accounts }]) => ({
          workId,
          reason: accounts
            ? accountWallReason(reason, accountWalls, accounts)
            : reason,
        })),
      ].slice(0, MOST_UNPLACED),
    };
  }

  function facts(): Omit<Sample, "hostSampleSeq" | "sampledAtMs"> {
    const counts = seats.counts();
    const quotaBlockedUntilMs = budgets?.blockedUntil();
    const quotaWaits = activeWaits();
    const accountWalls = skipped
      .slice(0, 32)
      .map(({ runner, why, untilMs }) => ({
        provider: runner,
        state: "exhausted" as const,
        // No time ends a failed sign-in. Its owner does.
        resetsAtMs: why === "limit" ? untilMs : null,
      }));
    const testPostgresMajors = harnessProvidesPostgres
      ? availableTestPostgres(config)
      : [];
    const diskWaits = budgets?.diskWaits?.() ?? [];
    const isStopped = paused || diskWaits.length > 0;
    const capacity = isStopped
      ? stoppedCapacity(diskWaits.length > 0, counts.activeAttempts > 0)
      : seats.capacity();
    return {
      ...counts,
      ...capacity,
      degraded: isStopped || skipped.length > 0,
      ...toolStatus(
        toolHolds(),
        skipped.length === 0 ? capacity.limitedBy : undefined,
      ),
      ...(budgets
        ? {
            accountBudgets: budgets.accounts(),
            runnerProviderRoutes: providerRoutes(config),
          }
        : {}),
      ...(settingsRevision > 0
        ? { runnerSettingsRevision: settingsRevision }
        : {}),
      ...(quotaBlockedUntilMs === undefined ? {} : { quotaBlockedUntilMs }),
      ...(quotaWaits.length ? { quotaWaits } : {}),
      accountWalls,
      ...(testPostgresMajors.length ? { testPostgresMajors } : {}),
      ...unplacedWork(diskWaits, accountWalls),
    };
  }

  async function send() {
    while (hasNews && !ending.aborted) {
      hasNews = false;
      const current = facts();
      const content = JSON.stringify(current);
      if (content === reported) continue;
      // The Hub may take a sample whose answer is lost.
      reported = undefined;
      sentAtMs = clock.now();
      try {
        await hub.status(
          {
            ...current,
            hostSampleSeq: ++seq,
            sampledAtMs: sentAtMs,
          },
          () => {
            if (legacyReported) return;
            legacyReported = true;
            log("optional-status-fields-refused");
          },
        );
        reported = content;
      } catch (error) {
        if (!mayPass(error)) {
          // The work goes on without it. The feed says if this host may not.
          log("status-refused", { reason: String(error) });
          return;
        }
        hasNews = true;
        await pause(RETRY_MS, ending);
      }
    }
  }

  function say(latest: readonly Skip[]) {
    skipped = latest;
    hasNews = true;
    sending ??= Promise.resolve()
      .then(send)
      .finally(() => {
        sending = undefined;
      });
  }

  return {
    say,
    enableTestPostgres() {
      harnessProvidesPostgres = true;
      say(skipped);
    },
    /** Another harness is installed, which has to confirm it anew. */
    forgetTestPostgres() {
      if (!harnessProvidesPostgres) return;
      harnessProvidesPostgres = false;
      say(skipped);
    },
    /** Whether the pinned harness confirmed the optional feature this host
     * advertises; an offer is admitted only on the same answer. */
    providesTestPostgres: () => harnessProvidesPostgres,
    settingsChanged(latest: readonly Skip[]) {
      unplaced.clear();
      waits.clear();
      settingsRevision += 1;
      say(latest);
    },
    /** Repeat the last word now and then. The Hub believes a wait for an
     * account only while it is fresh, and another release of the Hub may have
     * started meanwhile that takes more fields, or fewer. */
    refresh() {
      if (clock.now() - sentAtMs < REPORT_MS) return;
      reported = undefined;
      say(skipped);
    },
    /** A write began to wait for the disk, or none waits any more. */
    diskChanged() {
      paused = config.isPaused();
      say(skipped);
    },
    checkPause() {
      const current = config.isPaused();
      if (current === paused) return;
      paused = current;
      say(skipped);
    },
    /** Tell the Hub why no runner takes the work, or that one does now. False
     * when it heard the same before. */
    place(
      workId: string,
      reason?: string,
      untilMs?: number,
      accounts?: readonly string[],
    ): boolean {
      const sameWait = waits.get(workId) === untilMs;
      waits.delete(workId);
      if (untilMs !== undefined) waits.set(workId, untilMs);
      const [oldWait] = waits.keys();
      if (oldWait !== undefined && waits.size > MOST_UNPLACED)
        waits.delete(oldWait);
      const prior = unplaced.get(workId);
      if (
        prior?.reason === reason &&
        prior?.accounts?.join(" ") === accounts?.join(" ") &&
        sameWait
      )
        return false;
      unplaced.delete(workId);
      if (reason)
        unplaced.set(workId, { reason, ...(accounts ? { accounts } : {}) });
      const [oldest] = unplaced.keys();
      if (oldest !== undefined && unplaced.size > MOST_UNPLACED)
        unplaced.delete(oldest);
      say(skipped);
      return true;
    },
    /** An ending attempt can make room for a different stage. */
    freed() {
      if (seats.stageSlots !== undefined || paused || skipped.length > 0)
        say(skipped);
    },
    hasCurrentReport: () => reported === JSON.stringify(facts()),
    ended: () => sending,
  };
}
