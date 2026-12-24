// A fictional team builds scheduling software for community workshops.
// Time stays fixed in the captures and in any client using these replies.
import type {
  AccountBudget,
  HostCapacityEntry,
  MergeControl,
  PageInfo,
  ViewerBatchReply,
  ViewerHealthSummary,
  ViewerHelloReply,
  ViewerInboxItem,
  ViewerRowUpdate,
} from "@jig/protocol/contract";
import type { HealthDayTotals } from "@jig/protocol/health-totals";
import type {
  ViewerAnswer,
  ViewerCalls,
} from "../../../packages/app/src/protocol.ts";

export const sampleTime = Date.UTC(2026, 11, 23, 14, 8);
const minutesAgo = (minutes: number) => sampleTime - minutes * 60_000;
const inMinutes = (minutes: number) => minutesAgo(-minutes);
const stamp = {
  grantRevision: 1,
  grantExpiresAtMs: inMinutes(180),
  scopeDigest: `sha256:${"1".repeat(64)}`,
  serverTimeMs: sampleTime,
};

const booking = { slug: "bramblequay/slotboard", id: "916820443" };
const access = { slug: "bramblequay/passdesk", id: "916820447" };
const mail = { slug: "bramblequay/bellpost", id: "916820449" };
const people = {
  mira: "mira-sedgefall",
  owen: "owen-burrwick",
  tavi: "tavi-rillmere",
};
const questionId = "question:offer-expiry";
const pickupLabel = "ready-to-build";
const east = "d8".repeat(16);
const west = "e9".repeat(16);

const sampleCommit = (id: number) =>
  (id * 2_654_435_761).toString(16).repeat(4).slice(0, 40);

// The rows keep to what the Hub sends: an open GitHub issue has no workflow
// state, and a question puts its issue on hold.
function issue(
  repo: typeof booking,
  id: number,
  title: string,
  minutes: number,
  fields: Partial<ViewerRowUpdate>,
): ViewerRowUpdate {
  return {
    repoId: repo.slug,
    workId: `issue:github.com:${repo.id}:${id}`,
    issueKey: String(id),
    issueRef: {
      trackerInstanceId: "github.com",
      namespace: repo.id,
      issueId: String(id),
      issueKey: String(id),
    },
    title,
    url: `https://forge.example/${repo.slug}/issues/${id}`,
    evidenceRevision: 12,
    updatedAtMs: minutesAgo(minutes),
    state: "waiting",
    hostId: null,
    blockedBy: [],
    ...fields,
  };
}

function pull(
  repo: typeof booking,
  id: number,
  title: string,
  minutes: number,
  author: string,
  fields: Partial<ViewerRowUpdate>,
): ViewerRowUpdate {
  const mergeTarget = {
    forgeId: "github.com",
    repoId: repo.slug,
    pullId: `pull-${id}`,
    prNumber: id,
    headSha: sampleCommit(id),
    baseSha: sampleCommit(id - 31),
    baseRef: "main",
    evidenceRevision: 12,
  };
  return {
    repoId: repo.slug,
    workId: `pull:github.com:${repo.id}:${id}`,
    prNumber: id,
    title,
    url: `https://forge.example/${repo.slug}/pull/${id}`,
    evidenceRevision: 12,
    updatedAtMs: minutesAgo(minutes),
    hostId: null,
    state: "waiting",
    author,
    mergeTarget,
    ...fields,
  };
}

const question = issue(booking, 681, "Offer a spot from the waiting list", 23, {
  hostId: east,
  attempt: 2,
  agentAccount: "loom-day",
  assignee: people.mira,
  priority: 2,
  blockerKinds: ["hold"],
  holds: [{ holdId: questionId, kind: "hold", placedBy: "hub" }],
  reason: "On hold. Attempt 2 asked a person and waits for the answer.",
});
const repair = pull(
  access,
  894,
  "Keep a pass valid across midnight",
  4,
  people.owen,
  {
    state: "running",
    hostId: east,
    attempt: 1,
    agentAccount: "loom-review",
    agentStartedAtMs: minutesAgo(16),
    ciStatus: "failed",
    blockerKinds: ["ci-failing"],
    mergeReadiness: "blocked",
    repairRounds: 1,
    additions: 59,
    deletions: 14,
    reason: "Repair round 1 is running.",
    priority: 2,
  },
);
const ready = pull(
  mail,
  763,
  "Put the room name in reminders",
  9,
  people.tavi,
  {
    state: "ready-to-merge",
    ciStatus: "passed",
    mergeableState: "clean",
    mergeReadiness: "ready",
    checking: false,
    readinessExpiresAtMs: inMinutes(45),
    additions: 38,
    deletions: 7,
    priority: 2,
    changedFiles: 3,
  },
);
const held = pull(
  booking,
  735,
  "Archive unused booking templates",
  42,
  people.mira,
  {
    state: "blocked",
    ciStatus: "passed",
    mergeReadiness: "blocked",
    blockerKinds: ["hold"],
    holds: [
      {
        holdId: "template-hold",
        kind: "hold",
        placedBy: "viewer",
        placedAtMs: minutesAgo(42),
      },
    ],
    additions: 91,
    deletions: 32,
    priority: 3,
    reason: "On hold. Waiting for the hold to be lifted.",
  },
);
const guide = issue(access, 879, "Add a large-print check-in sheet", 69, {
  priority: 3,
  assignee: people.owen,
});
const running = (
  hostId: string,
  attempt: number,
  minutes: number,
  assignee: string,
  priority: number,
): Partial<ViewerRowUpdate> => ({
  state: "running",
  hostId,
  attempt,
  agentAccount: hostId === east ? "loom-day" : "loom-review",
  agentStartedAtMs: minutesAgo(minutes),
  assignee,
  priority,
  reason: `Attempt ${attempt} is running.`,
});
// Work lists pull requests in their own group, so these are all issues.
const active = [
  issue(
    booking,
    694,
    "Show places left on the workshop list",
    11,
    running(east, 1, 27, people.mira, 2),
  ),
  question,
  issue(
    mail,
    754,
    "Let people pause workshop news",
    6,
    running(west, 2, 12, people.owen, 3),
  ),
  issue(
    mail,
    748,
    "Group reminders for shared bookings",
    18,
    running(west, 1, 43, people.tavi, 3),
  ),
];
const pulls = [
  ready,
  repair,
  held,
  pull(mail, 769, "Preview a reminder before sending", 14, people.tavi, {
    state: "blocked",
    ciStatus: "running",
    mergeReadiness: "blocked",
    additions: 118,
    deletions: 26,
    priority: 3,
    reason: "Waiting for checks to finish.",
  }),
  pull(access, 908, "Save the check-in desk choice", 51, people.owen, {
    state: "blocked",
    ciStatus: "passed",
    mergeReadiness: "blocked",
    blockerKinds: ["review-needed"],
    additions: 47,
    deletions: 9,
    priority: 4,
    reason: "Waiting for the reviewer to review this commit.",
  }),
];
const queue = [
  issue(booking, 710, "Keep consecutive slots together", 37, { priority: 2 }),
  issue(mail, 772, "Send one receipt for a group booking", 61, { priority: 3 }),
  guide,
  issue(access, 883, "Translate the check-in sheet", 57, {
    priority: 3,
    blockedBy: guide.issueRef ? [guide.issueRef] : [],
    blockerKinds: ["dependency-blocked"],
  }),
  issue(booking, 702, "Show next month's holiday hours", 74, { priority: 4 }),
  issue(mail, 757, "Update the reminder footer", 101, { priority: 4 }),
].map((row) => ({ ...row, issueLabels: [pickupLabel] }));
const rows = [...new Set([...active, ...pulls, ...queue])];

const questionDigest = `sha256:${"6".repeat(64)}`;
const inbox: ViewerInboxItem[] = [
  {
    inboxId: questionId,
    workId: question.workId,
    repoId: question.repoId,
    category: "needs-decision",
    summary: "Choose when a waiting-list offer expires",
    createdAtMs: question.updatedAtMs,
    occurrenceId: questionId,
    questionDigest,
    decision: {
      occurrenceId: questionId,
      questionDigest,
      receiver: `pickup@${booking.slug}#681`,
      destination: {
        kind: "issue",
        issueRef: {
          trackerInstanceId: "github.com",
          namespace: booking.id,
          issueId: "681",
          issueKey: "681",
        },
      },
      key: "question-2",
      framingDigest: "86858a03dbe2",
      answerTo: "hub",
      framing: {
        schema: "parked-decision/v1",
        class: "product-decision",
        call: {
          id: "Offer",
          question: "How long should someone have to claim a free spot?",
          options: [
            {
              id: "A",
              name: "Until the next evening",
              summary: "Give people time to check their plans.",
              pay: ["The slot stays reserved longer."],
            },
            {
              id: "B",
              name: "Four hours",
              summary: "Offer the spot to someone else sooner.",
              pay: ["Some people may miss the offer."],
            },
          ],
          recommended: "A",
          why: "People often read workshop mail after work.",
        },
        steps: [],
        alreadyDone:
          "The waiting list can reserve a freed spot and notify the first person.",
      },
    },
  },
  {
    inboxId: "room-reminder-ready",
    workId: ready.workId,
    repoId: ready.repoId,
    category: "merge-ready",
    summary: "Put the room name in reminders",
    createdAtMs: ready.updatedAtMs,
  },
];

function machine(
  hostId: string,
  displayName: string,
  totalSlots: number,
  usedSlots: number,
  repos: string[],
): HostCapacityEntry {
  return {
    hostId,
    displayName,
    totalSlots,
    usedSlots,
    availableSlots: totalSlots - usedSlots,
    hostKind: "shared",
    ownership: "team",
    ownerPrincipalId: null,
    status: "online",
    lastSeenAtMs: minutesAgo(1),
    incarnation: `boot-${displayName}`,
    packageSetStatus: "compatible",
    ownerLeaseRepos: repos,
    activeAttemptCount: usedSlots,
    accountWalls: [],
    circuitBreakerStates: [],
    unresolvedEffectCount: 0,
    metrics24h: {
      completedAttempts: hostId === east ? 12 : 7,
      failedAttempts: hostId === east ? 1 : 0,
      abortedAttempts: 0,
      medianAttemptDurationMs: 802_000,
      slotUtilizationPct: hostId === east ? 61 : 34,
      tokenSummary: {
        inputTokens: 1_352_012,
        outputTokens: 87_044,
        cacheReadTokens: 891_279,
      },
    },
  };
}
const hosts = [
  machine(east, "spindle-east", 2, 2, [booking.slug, access.slug]),
  machine(west, "spindle-west", 2, 2, [mail.slug]),
];
const budgets = [
  { name: "loom-day", shared: true, used: 23, week: 37 },
  { name: "loom-review", shared: true, used: 69, week: 57 },
  { name: "loom-spare", shared: false, used: 93, week: 81 },
].map(
  ({ used, week, ...account }): AccountBudget => ({
    ...account,
    provider: "other",
    readAtMs: minutesAgo(3),
    limitUntilMs: null,
    windows: [
      {
        name: "short",
        usedPercent: used,
        resetsAtMs: inMinutes(96),
        reservePercent: 5,
      },
      {
        name: "weekly",
        usedPercent: week,
        resetsAtMs: inMinutes(3_940),
        reservePercent: 5,
      },
    ],
  }),
);

const health: ViewerHealthSummary = {
  quarantineActive: false,
  activeHosts: hosts.length,
  hosts,
  degradedSources: [],
  escalatedEffects: 0,
  hubCircuitBreakers: { complete: true, holds: [] },
  accounts: budgets,
};

const page = (totalEstimate: number): PageInfo => ({
  hasMore: false,
  nextCursor: null,
  limit: 50,
  watermarkRevision: 16,
  totalEstimate,
});
const cursor = "bramblequay-feed";
const snapshot = {
  ...stamp,
  streamSeq: 16,
  cursor,
  rows,
  inbox,
  health,
  page: page(rows.length),
};
const heartbeat: ViewerBatchReply["payload"] = {
  ...stamp,
  streamSeq: snapshot.streamSeq,
  cursor,
  updates: [],
  removals: [],
};
const hello: ViewerHelloReply["payload"] = {
  ...stamp,
  instanceId: "bramblequay-sample",
  principalId: people.mira,
  principalKind: "human",
  fleetScope: "all",
  capabilities: [
    "work.read",
    "work.operate",
    "work.merge",
    "health.read",
    "fleet.read",
  ],
  csrfToken: "sample-viewer".repeat(3),
  repositories: [booking.slug, access.slug, mail.slug],
  workIdentities: [{ source: "github", id: people.mira }],
  githubPickupLabel: pickupLabel,
};

const covers = [booking.slug, access.slug, mail.slug];
const dayMs = 86_400_000;
const midnight = Math.floor(sampleTime / dayMs) * dayMs;

function slotPeriod(
  days: number,
  slots: number,
  utilization: number,
  launches: number,
) {
  const slotMs = slots * days * dayMs;
  return {
    sinceMs: sampleTime - days * dayMs,
    busyMs: (slotMs * utilization) / 100,
    slotMs,
    launches,
    unmeasured: 0,
  };
}

const slotUsage = hosts.map((host, index) => {
  const {
    hostId,
    displayName,
    totalSlots,
    usedSlots,
    availableSlots,
    lastSeenAtMs,
  } = host;
  const slots = totalSlots ?? 0;
  return {
    hostId,
    label: displayName,
    slots,
    busyNow: usedSlots,
    usableSlots: totalSlots,
    availableSlots,
    limitedBy: null,
    reportedAtMs: lastSeenAtMs,
    day: slotPeriod(1, slots, index === 0 ? 61 : 34, index === 0 ? 13 : 7),
    week: slotPeriod(7, slots, index === 0 ? 53 : 39, index === 0 ? 64 : 48),
    models: [],
  };
});

type SampleRead =
  | "viewer.snapshot"
  | "host.capacity"
  | "inbox.list"
  | "health.stall"
  | "health.use"
  | "priorities.status"
  | "rollout.status";

export const sampleReplies = {
  "viewer.hello": hello,
  "viewer.snapshot": snapshot,
  "viewer.changes": heartbeat,
  "host.capacity": { ...stamp, items: hosts, page: page(hosts.length) },
  "inbox.list": { serverTimeMs: sampleTime, messages: [], more: 0 },
  "health.stall": { ...stamp, worst: null },
  "health.use": {
    ...stamp,
    hosts: slotUsage,
    hostsLeftOut: 0,
    withheld: false,
    waitingForHost: 0,
    waitingForApproval: 0,
  },
  "rollout.status": {
    generation: 0,
    state: "off",
    transitionId: null,
    approval: null,
    overlapEndsAtMs: null,
    revocationsCheckedAtMs: null,
    hub: { digest: stamp.scopeDigest, step: null },
    handover: null,
    stoppedBecause: null,
    unavailable: 0,
    upgraded: 0,
    installations: [],
    nextAction: "No rollout scheduled.",
  },
  "priorities.status": {
    ...stamp,
    weekStartMs: minutesAgo(3_728),
    individualRevision: null,
    records: [],
    lanes: [],
    holds: [],
    urgent: 0,
    highBugs: 0,
    unallocated: 19,
    problems: [],
  },
} satisfies {
  "viewer.hello": ViewerHelloReply["payload"];
  "viewer.changes": ViewerBatchReply["payload"];
} & { [K in SampleRead]: ViewerAnswer<K> };

export function sampleWorkList({
  filter,
}: ViewerCalls["work.list"]["request"]["payload"]): ViewerAnswer<"work.list"> {
  const groups = { active, pulls, queue, outside: [] };
  const text = (filter?.query ?? filter?.titleContains ?? "").toLowerCase();
  // The stills exercise the default Work groups. The sample supports their
  // scope, repository and text filters. Other Work filters belong to the hub.
  const matches = (row: ViewerRowUpdate) => {
    if (filter?.repoIds?.length && !filter.repoIds.includes(row.repoId))
      return false;
    if (
      filter?.workScope === "mine" &&
      row.assignee !== people.mira &&
      row.author !== people.mira
    )
      return false;
    return `${row.title ?? ""} ${row.issueKey ?? row.prNumber ?? ""}`
      .toLowerCase()
      .includes(text);
  };
  const items = (filter?.group ? groups[filter.group] : rows).filter(matches);
  return {
    ...stamp,
    items,
    page: page(items.length),
    groupCounts: {
      active: active.filter(matches).length,
      pulls: pulls.filter(matches).length,
      queue: queue.filter(matches).length,
      outside: 0,
    },
  };
}

export function sampleWorkShow(
  workId: string,
): ViewerAnswer<"work.show"> | undefined {
  const row = rows.find((item) => item.workId === workId);
  return (
    row && {
      ...stamp,
      row,
      activeAttempt: row.state === "running" ? (row.attempt ?? null) : null,
    }
  );
}

export function sampleMergeShow(workIds: string[]): ViewerAnswer<"merge.show"> {
  const { grantRevision, grantExpiresAtMs, serverTimeMs } = stamp;
  return {
    grantRevision,
    grantExpiresAtMs,
    serverTimeMs,
    items: pulls.flatMap((row): MergeControl[] => {
      const target = row.mergeTarget;
      if (!target || !workIds.includes(row.workId)) return [];
      const canMerge = row === ready;
      const onHold = row === held;
      const waitsFor: MergeControl["waitsFor"] = [];
      if (onHold) waitsFor.push("hold");
      if (row.blockerKinds?.includes("review-needed")) waitsFor.push("review");
      if (row.ciStatus === "failed") waitsFor.push("check-failed");
      if (row.ciStatus === "running") waitsFor.push("checks");
      return [
        {
          workId: row.workId,
          repoId: row.repoId,
          prNumber: target.prNumber,
          ...(row.title ? { title: row.title } : {}),
          evidenceRevision: row.evidenceRevision,
          headSha: target.headSha,
          baseRef: target.baseRef,
          button: canMerge ? "merge" : "none",
          // The Hub offers the switch only while the change still waits.
          whenReady:
            canMerge || onHold || row === repair ? "unavailable" : "off",
          waitsFor,
          ...(onHold ? { unavailable: "held" } : {}),
          ...(canMerge
            ? {
                comparison: {
                  baseSha: target.baseSha,
                  files: [
                    "src/reminder-text.ts",
                    "src/workshop-lookup.ts",
                    "tests/reminder-text.test.ts",
                  ].map((path) => ({ path })),
                  checks: ["Reminder rendering", "Message delivery"].map(
                    (name) => ({ name, required: true, status: "passed" }),
                  ),
                },
              }
            : {}),
        },
      ];
    }),
  };
}

export function sampleRounds(
  workId: string,
): ViewerAnswer<"work.rounds"> | undefined {
  const row = rows.find((item) => item.workId === workId);
  if (!row) return undefined;
  const rounds = row.mergeTarget
    ? [
        {
          round: 1,
          headSha: row.mergeTarget.headSha,
          startedAtMs: row.updatedAtMs - 540_000,
          endedAtMs: row === repair ? null : row.updatedAtMs,
          newComments: measuredCount(0),
          openThreads: measuredCount(0),
          failures: measuredCount(row === repair ? 1 : 0),
          conflicts: measuredCount(0),
        },
      ]
    : [];
  return {
    ...stamp,
    workId,
    prNumber: row.prNumber ?? null,
    covers: [row.repoId],
    totalRounds: rounds.length,
    truncated: false,
    keptFromMs: null,
    rounds,
  };
}

const measuredCount = (count: number) => ({ kind: "measured" as const, count });

export function sampleTotals(days: 7 | 14): ViewerAnswer<"health.totals"> {
  const keptFromMs = midnight - 28 * dayMs;
  const merges = [1, 0, 3, 1, 2, 0, 1, 2, 0, 1, 3, 2, 1, 2];
  return {
    ...stamp,
    days,
    covers,
    keptFromMs,
    firstMergeSeenAtMs: keptFromMs + dayMs,
    series: merges
      .map(
        (count, index): HealthDayTotals => ({
          dayStartMs: midnight - (merges.length - index - 1) * dayMs,
          merges: { kind: "measured", total: count, count: 1, missing: 0 },
          cycleTimeMs: count
            ? {
                kind: "measured",
                total: count * (index + 9) * 241_000,
                count,
                missing: 0,
              }
            : { kind: "absent", missing: 0 },
          agentDurationMs: count
            ? {
                kind: "measured",
                total: count * (index + 5) * 64_000,
                count,
                missing: 0,
              }
            : { kind: "absent", missing: 0 },
        }),
      )
      .slice(-days),
  };
}

export function sampleDeliveries(
  days: 7 | 14,
): ViewerAnswer<"health.deliveries"> {
  // These stage samples have no overlap: each delivery used one stage.
  const stages = [
    { stage: "pickup", deliveries: days + 3, complete: 3 },
    { stage: "repair", deliveries: 4, complete: 1 },
    { stage: "follow-up", deliveries: 2, complete: 1 },
  ] as const;
  const all = {
    stage: "all" as const,
    deliveries: stages.reduce((total, stage) => total + stage.deliveries, 0),
    complete: stages.reduce((total, stage) => total + stage.complete, 0),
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
