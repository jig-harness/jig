// The Health page of the demo. How busy the machines are follows from the work;
// the figures of the past days are fixed.
import type {
  AccountBudget,
  HostCapacityEntry,
  ViewerHealthSummary,
} from "@jig/protocol/contract";
import type { HealthDayTotals } from "@jig/protocol/health-totals";
import type { ViewerAnswer } from "../../../packages/app/src/protocol.ts";
import {
  busyOn,
  type Machine,
  machines,
  mayStart,
  MINUTE,
  repos,
  type Team,
} from "./team.ts";

const DAY_MS = 24 * 60 * MINUTE;
const covers = repos.map(({ slug }) => slug);

/** What every reply says about the visitor's access and the time. */
export interface Stamp {
  readonly grantRevision: number;
  readonly grantExpiresAtMs: number;
  readonly scopeDigest: string;
  readonly serverTimeMs: number;
}

const day = {
  "spindle-east": { completed: 12, failed: 1, day: 61, week: 53, launches: 64 },
  "spindle-west": { completed: 7, failed: 0, day: 34, week: 39, launches: 48 },
} as const;
const figures = ({ name }: Machine) =>
  name === "spindle-east" ? day["spindle-east"] : day["spindle-west"];

function hostOf(machine: Machine, team: Team, now: number): HostCapacityEntry {
  const usedSlots = busyOn(team, machine).length;
  const { completed, failed, day: utilization } = figures(machine);
  return {
    hostId: machine.id,
    displayName: machine.name,
    totalSlots: machine.slots,
    usedSlots,
    availableSlots: machine.slots - usedSlots,
    hostKind: "shared",
    ownership: "team",
    ownerPrincipalId: null,
    status: "online",
    lastSeenAtMs: now - (now % 20_000),
    incarnation: `boot-${machine.name}`,
    packageSetStatus: "compatible",
    ownerLeaseRepos: machine.repos.map(({ slug }) => slug),
    activeAttemptCount: usedSlots,
    accountWalls: [],
    circuitBreakerStates: [],
    unresolvedEffectCount: 0,
    metrics24h: {
      completedAttempts: completed,
      failedAttempts: failed,
      abortedAttempts: 0,
      medianAttemptDurationMs: 802_000,
      slotUtilizationPct: utilization,
      tokenSummary: {
        inputTokens: 1_352_012,
        outputTokens: 87_044,
        cacheReadTokens: 891_279,
      },
    },
  };
}

export const hostsOf = (team: Team, now: number): HostCapacityEntry[] =>
  machines.map((machine) => hostOf(machine, team, now));

const accountsOf = ({ startedAtMs }: Team): AccountBudget[] =>
  [
    { name: "loom-day", shared: true, used: 23, week: 37 },
    { name: "loom-review", shared: true, used: 69, week: 57 },
    { name: "loom-spare", shared: false, used: 93, week: 81 },
  ].map(({ used, week, ...account }) => ({
    ...account,
    provider: "other",
    readAtMs: startedAtMs - 3 * MINUTE,
    limitUntilMs: null,
    windows: [
      {
        name: "short",
        usedPercent: used,
        durationMs: 300 * MINUTE,
        resetsAtMs: startedAtMs + 96 * MINUTE,
        reservePercent: 5,
      },
      {
        name: "weekly",
        usedPercent: week,
        durationMs: 7 * DAY_MS,
        resetsAtMs: startedAtMs + 3_940 * MINUTE,
        reservePercent: 5,
      },
    ],
  }));

export function summaryOf(team: Team, now: number): ViewerHealthSummary {
  const hosts = hostsOf(team, now);
  return {
    quarantineActive: false,
    activeHosts: hosts.length,
    hosts,
    degradedSources: [],
    escalatedEffects: 0,
    hubCircuitBreakers: { complete: true, holds: [] },
    accounts: accountsOf(team),
  };
}

export function useOf(team: Team, stamp: Stamp): ViewerAnswer<"health.use"> {
  const now = stamp.serverTimeMs;
  const period = (
    days: number,
    slots: number,
    busy: number,
    launches: number,
  ) => {
    const slotMs = slots * days * DAY_MS;
    return {
      sinceMs: now - days * DAY_MS,
      busyMs: (slotMs * busy) / 100,
      slotMs,
      launches,
      unmeasured: 0,
    };
  };
  return {
    ...stamp,
    hosts: machines.map((machine) => {
      const { slots } = machine;
      const busyNow = busyOn(team, machine).length;
      const { completed, failed, ...past } = figures(machine);
      return {
        hostId: machine.id,
        label: machine.name,
        slots,
        busyNow,
        usableSlots: slots,
        availableSlots: slots - busyNow,
        limitedBy: null,
        reportedAtMs: now,
        day: period(1, slots, past.day, completed + failed),
        week: period(7, slots, past.week, past.launches),
        models: [],
      };
    }),
    hostsLeftOut: 0,
    withheld: false,
    waitingForHost: team.items.filter((item) => mayStart(item, team)).length,
    waitingForApproval: team.items.filter(
      ({ attempt }) =>
        attempt?.approval && !attempt.endedAtMs && !attempt.approval.approvedBy,
    ).length,
  };
}

export const rolloutOf = ({
  scopeDigest,
}: Stamp): ViewerAnswer<"rollout.status"> => ({
  generation: 0,
  state: "off",
  transitionId: null,
  approval: null,
  overlapEndsAtMs: null,
  revocationsCheckedAtMs: null,
  hub: { digest: scopeDigest, step: null },
  handover: null,
  stoppedBecause: null,
  unavailable: 0,
  upgraded: 0,
  installations: [],
  nextAction: "No rollout scheduled.",
});

export const prioritiesOf = (
  team: Team,
  stamp: Stamp,
): ViewerAnswer<"priorities.status"> => ({
  ...stamp,
  weekStartMs: stamp.serverTimeMs - 3_728 * MINUTE,
  individualRevision: null,
  records: [],
  lanes: [],
  holds: [],
  urgent: 0,
  highBugs: 0,
  unallocated: team.items.filter(({ kind }) => kind === "issue").length,
  problems: [],
});

export function totalsOf(
  days: 7 | 14,
  team: Team,
  stamp: Stamp,
): ViewerAnswer<"health.totals"> {
  const midnight = Math.floor(stamp.serverTimeMs / DAY_MS) * DAY_MS;
  const keptFromMs = midnight - 28 * DAY_MS;
  const merges = [1, 0, 3, 1, 2, 0, 1, 2, 0, 1, 3, 2, 1, 2 + team.merges];
  const cycleOf = (index: number) => (index + 9) * 241_000;
  // The merges of one day took the same time, so the middle one is on the day
  // where half of them have passed.
  const shown = merges
    .map((count, index) => ({ count, cycleMs: cycleOf(index) }))
    .slice(-days);
  const times = shown.flatMap(({ count, cycleMs }) =>
    Array.from({ length: count }, () => cycleMs),
  );
  const time = (count: number, each: number): HealthDayTotals["cycleTimeMs"] =>
    count
      ? { kind: "measured", total: count * each, count, missing: 0 }
      : { kind: "absent", missing: 0 };
  return {
    ...stamp,
    days,
    covers,
    keptFromMs,
    firstMergeSeenAtMs: keptFromMs + DAY_MS,
    series: merges
      .map(
        (count, index): HealthDayTotals => ({
          dayStartMs: midnight - (merges.length - index - 1) * DAY_MS,
          merges: { kind: "measured", total: count, count: 1, missing: 0 },
          cycleTimeMs: time(count, cycleOf(index)),
          agentDurationMs: time(count, (index + 5) * 64_000),
        }),
      )
      .slice(-days),
    cycleMedian: {
      kind: "measured",
      medianMs: times[times.length >> 1] ?? 0,
      count: times.length,
      missing: 0,
    },
  };
}

export function deliveriesOf(
  days: 7 | 14,
  stamp: Stamp,
): ViewerAnswer<"health.deliveries"> {
  // The stages do not overlap: each delivery used one of them.
  const stages = [
    { stage: "pickup", deliveries: days + 3, complete: 3 },
    { stage: "repair", deliveries: 4, complete: 1 },
    { stage: "follow-up", deliveries: 2, complete: 1 },
  ] as const;
  const sum = (field: "deliveries" | "complete") =>
    stages.reduce((total, stage) => total + stage[field], 0);
  const all = {
    stage: "all" as const,
    deliveries: sum("deliveries"),
    complete: sum("complete"),
  };
  const spread = (median: number) => ({
    median,
    min: median * 0.6,
    max: median * 1.6,
  });
  return {
    ...stamp,
    days,
    covers,
    withheld: 0,
    beyondKept: 0,
    recent: [],
    stages: [...stages, all].map(({ stage, deliveries, complete }) => ({
      stage,
      deliveries,
      complete,
      attempts: { median: 1, min: 1, max: 1 },
      inputTokens: spread(65_000),
      cacheReadTokens: spread(92_000),
      cacheWriteTokens: spread(10_000),
      outputTokens: spread(9_000),
      totalTokens: spread(176_000),
      modelCalls: spread(35),
      calledChanges: complete,
    })),
  };
}

export function cachingOf(stamp: Stamp): ViewerAnswer<"health.caching"> {
  const model = (
    provider: string,
    name: string,
    runs: number,
    calls: number,
    cachedTokens: number,
    freshTokens: number,
    losses: number,
  ) => ({
    provider,
    model: name,
    runs,
    statedRuns: runs,
    cachedTokens,
    freshTokens,
    calledRuns: runs,
    calls,
    calledFreshTokens: freshTokens,
    watchedRuns: runs,
    losingRuns: losses,
    losses,
  });
  return {
    ...stamp,
    sinceMs: stamp.serverTimeMs - 7 * DAY_MS,
    withheld: false,
    modelsLeftOut: 0,
    models: [
      model("anthropic", "claude-opus-5-6", 96, 4_100, 236e6, 13e6, 3),
      model("openai", "gpt-6.2-sol", 41, 1_700, 88e6, 4.1e6, 0),
    ],
  };
}
