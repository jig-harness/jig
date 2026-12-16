/**
 * Multi-host Relay Inbox + Health fixture built on top of `relayWorkLine` and
 * `picks` so real-browser acceptance tests can exercise durable Inbox bindings,
 * separate send submission vs station receipt events, optionVersion drift,
 * Work ↔ Inbox links, Health 7d/14d ranges, stale-host capacity exclusion,
 * host display filtering, and owner vs non-owner visibility.
 */
import type {
  DashboardHealthSummary,
  InboxDecisionMetadata,
  LineDecision,
  LineNeed,
  LineSnapshot,
} from "../plugin/dispatch/lib/dashboard-contract.ts";
import { buildInboxMetadata } from "../plugin/dispatch/lib/dashboard-inbox.ts";
import { Defect } from "../plugin/shared/errors.ts";
import { fixture } from "./fixtures.ts";
import { relayWorkLine } from "./fixture-relay-work.ts";

export const INBOX_QUESTION_ID = "q_inbox_501_v1";
export const INBOX_OPTION_VERSION_V1 = "opt_inbox_501_v1";
export const INBOX_OPTION_VERSION_V2 = "opt_inbox_501_v2";
export const INBOX_AUTH_QUESTION_ID = "q_inbox_503_auth";

const GENERATED_AT = "2026-11-03T16:45:00.000Z";

function cleanDecision(decision: LineDecision): LineDecision {
  const { answerState: _a, answers: _b, acted: _c, ...rest } = decision;
  return rest;
}

function buildHealth(fleetResourcesVisible: boolean): DashboardHealthSummary {
  const series = Array.from({ length: 14 }, (_, i) => {
    const dayNum = 21 + i;
    const month = dayNum <= 31 ? "10" : "11";
    const day = String(dayNum <= 31 ? dayNum : dayNum - 31).padStart(2, "0");
    return {
      day: `2026-${month}-${day}`,
      merges: i < 7 ? 2 : 4,
      medianCycleMs: i < 7 ? 3_600_000 : 5_400_000,
      cycleSamples: i < 7 ? 2 : 4,
      stalled: i % 3 === 0 ? 1 : 0,
      occupancyHours: i < 7 ? 5 : 8.5,
    };
  });
  return {
    generatedAt: GENERATED_AT,
    windowDays: 14,
    capacity: fleetResourcesVisible
      ? {
          busySlots: 6,
          totalSlots: 10,
          occupancy: 0.6,
          includedHosts: ["host-cedar", "host-elm"],
          excludedStaleHosts: ["host-pine"],
          partialCoverage: true,
        }
      : null,
    merges: {
      total: 42,
      medianCycleMs: 4_860_000, // 1h 21m pooled raw median across all 42 merges
      cycleSampleCount: 42,
    },
    stalled: 5,
    occupancyHours: 94.5,
    series,
    hosts: [
      {
        host: "host-cedar",
        name: "Cedar",
        health: "green",
        reportAgeMs: 14_000,
        lastReportAt: "2026-11-03T16:44:46.000Z",
        repositories: ["example-org/web", "example-org/api"],
        includedInCapacity: true,
        ...(fleetResourcesVisible
          ? {
              capacity: { busySlots: 4, totalSlots: 6, occupancy: 0.67 },
              resources: { loadFactor: 0.72, binds: "memory" as const },
            }
          : {}),
      },
      {
        host: "host-elm",
        name: "Elm",
        health: "green",
        reportAgeMs: 9_000,
        lastReportAt: "2026-11-03T16:44:51.000Z",
        repositories: ["example-org/web"],
        includedInCapacity: true,
        ...(fleetResourcesVisible
          ? {
              capacity: { busySlots: 2, totalSlots: 4, occupancy: 0.5 },
              resources: { loadFactor: 0.45, binds: "processors" as const },
            }
          : {}),
      },
      {
        host: "host-pine",
        name: "Pine",
        health: "stale",
        reportAgeMs: 1_920_000,
        lastReportAt: "2026-11-03T16:13:00.000Z",
        repositories: ["example-org/api"],
        includedInCapacity: false,
      },
    ],
    fleetResourcesVisible,
  };
}

function inboxNeed(
  base: LineNeed,
  opts: {
    host: string;
    hostName: string;
    questionId: string;
    optionVersion: string;
    evidence: string[];
    viewerLogin: string | null;
    acted?: boolean;
  },
): LineNeed {
  const first = base.decisions[0];
  if (first === undefined) throw new Defect("Missing picks decision");
  const clean = cleanDecision(first);
  const inbox: InboxDecisionMetadata = {
    ...buildInboxMetadata(clean, {
      repo: base.repo,
      target: base.target,
      pr: base.pr,
      reason: base.reason,
      host: opts.host,
      hostName: opts.hostName,
    }),
    questionId: opts.questionId,
    optionVersion: opts.optionVersion,
    evidence: opts.evidence,
    actor: {
      viewerLogin: opts.viewerLogin,
      forgeLogin: opts.acted ? "maintainer-a" : null,
      device: "workstation-1",
    },
    ...(opts.acted
      ? {
          submission: {
            state: "submitted",
            at: "2026-11-03T16:45:10.000Z",
            optionName: clean.options?.[0]?.name ?? "Approve",
            optionVersion: opts.optionVersion,
            actor: {
              viewerLogin: opts.viewerLogin,
              forgeLogin: "maintainer-a",
            },
            reference: `${base.url}#issuecomment-701`,
          },
          receipt: {
            state: "acted",
            at: "2026-11-03T16:45:40.000Z",
            outcome: "done",
            actor: { viewerLogin: null, forgeLogin: "maintainer-a" },
            detail: "Drive resumed with the chosen option.",
          },
        }
      : {}),
  };
  return {
    ...base,
    host: opts.host,
    hostName: opts.hostName,
    links: {
      items: [
        {
          key: "WEB-501",
          url: "https://issues.example/WEB-501",
        },
      ],
      prs: [],
    },
    decisions: [{ ...clean, inbox }],
  };
}

export function relayInboxHealthLine(options?: {
  fleetResourcesVisible?: boolean;
  actedQuestionId?: string | null;
  optionVersion?: string;
}): LineSnapshot {
  const fleetResourcesVisible = options?.fleetResourcesVisible ?? true;
  const actedQuestionId = options?.actedQuestionId ?? null;
  const optionVersion = options?.optionVersion ?? INBOX_OPTION_VERSION_V1;

  const base = relayWorkLine();
  const picksNeeds = fixture("picks").line?.needs ?? [];
  const firstPick = picksNeeds[0];
  const authPick = picksNeeds[2];
  if (firstPick === undefined || authPick === undefined) {
    throw new Defect("Missing picks needs for Relay Inbox fixture");
  }

  const primaryNeed = inboxNeed(firstPick, {
    host: "host-cedar",
    hostName: "Cedar",
    questionId: INBOX_QUESTION_ID,
    optionVersion,
    evidence: [
      "Checks passed on head commit 3fa9c2d1",
      "Reviewer requested confirmation on fallback timeout",
    ],
    viewerLogin: "alice@example.com",
    acted: actedQuestionId === INBOX_QUESTION_ID,
  });

  const authNeed = inboxNeed(authPick, {
    host: "host-elm",
    hostName: "Elm",
    questionId: INBOX_AUTH_QUESTION_ID,
    optionVersion: "opt_inbox_503_v1",
    evidence: [
      "Migration drops legacy sessions column",
      "Rollback requires restoring snapshot backup",
    ],
    viewerLogin: "alice@example.com",
    acted: actedQuestionId === INBOX_AUTH_QUESTION_ID,
  });

  const health = buildHealth(fleetResourcesVisible);
  const hosts = health.hosts.map((h) => ({
    host: h.host,
    name: h.name,
    incarnation: `inc-${h.host}`,
    version: "0.435.0",
    repositories: h.repositories,
    lastReportAt: h.lastReportAt,
    health: h.health,
    ...(h.capacity === undefined
      ? {}
      : {
          capacity: {
            busy: h.capacity.busySlots,
            slots: h.capacity.totalSlots,
          },
        }),
  }));

  const ready = (base.ready ?? []).map((r) => ({
    ...r,
    host: r.host === "cedar" ? "host-cedar" : "host-pine",
  }));
  const sessions = base.sessions.map((s) => ({
    ...s,
    host: "host-cedar",
    hostName: "Cedar",
  }));
  const queue = base.queue.map((q) => ({
    ...q,
    host: "host-elm",
    hostName: "Elm",
  }));

  return {
    ...base,
    accounts: fleetResourcesVisible ? base.accounts : [],
    ready,
    sessions,
    queue,
    needs: [primaryNeed, authNeed],
    hosts,
    hubHealth: {
      class: "green",
      at: GENERATED_AT,
      jobs: fleetResourcesVisible
        ? [
            {
              job: "snapshot-fold",
              class: "green",
              lastRunAt: "2026-11-03T16:44:50.000Z",
              consecutiveFailures: 0,
            },
          ]
        : [],
      thresholds: [],
      feeds: [],
      sinks: [],
      changes: {
        held: {},
        wakeups: fleetResourcesVisible ? 18 : 0,
        cursorsExpired: 0,
      },
    },
    health,
    summary: {
      sessions: sessions.length,
      needs: 2,
      ready: ready.length,
      mergeNow: ready.filter((r) => r.lane === "merge-now").length,
      queue: queue.length,
      repos: base.repos.length,
      hosts: hosts.length,
      openDecisions: 2,
    },
  };
}
