/**
 * What a viewer granted a list of repositories receives from `/feed`
 * (`core/feed-scope.ts`): the public facts of those repositories, with no
 * other repository, account, workspace, path or host figure anywhere in the
 * serialized answer, in a record or in a count. Every private value of the
 * fixture starts with `priv-`, so one search of the answer's text holds the
 * rule for every field, a new one included.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  LineNeed,
  LineReady,
  LineSession,
  LineWork,
} from "../../../dispatch/lib/dashboard-contract.ts";
import { fakePorts } from "../../core/__tests__/fake-ports.ts";
import {
  FOLD_VERSION,
  type FeedRecordEnvelope,
  type HostRepoProjection,
} from "../../core/feed-fold.ts";
import { feedRoute } from "../../core/feed-routes.ts";
import { evaluateHealth } from "../../core/health.ts";
import { writeReport } from "../../core/host-operations.ts";
import { metricWindows } from "../../core/metric-windows.ts";
import { hostPartition } from "../../core/partitions.ts";
import { runUnit } from "../../core/unit.ts";
import { createStorage } from "../../storage/storage.ts";
import { DATABASE_FILE } from "../backup.ts";
import { openHubSqlite, type HubSqlite } from "../sqlite.ts";
import { enrollHost, HOST_VERSION } from "./feed-fixture.ts";

const NOW = 1_800_000_000_000;
const AT = "2026-12-09T10:00:00.000Z";
const HOST = "44444444444444444444444444444444";
const OTHER_HOST = "55555555555555555555555555555555";
/** A host's own slots: numbers no public fact of the fixture has. */
const BUSY = 70_707;
const SLOTS = 80_808;

const PULL = "https://github.com/acme/alpha/pull/7";
const FOREIGN = "https://github.com/acme/secret/issues/9";

const links = {
  items: [
    { key: "#3", url: "https://github.com/acme/alpha/issues/3" },
    { key: "acme/secret#9", url: FOREIGN },
  ],
  prs: [{ number: 8, url: "https://github.com/acme/secret/pull/8" }],
};

const need: LineNeed = {
  cause: "parked",
  stage: "rearm",
  repo: "acme/alpha",
  target: "PR #7",
  pr: 7,
  item: "acme/secret#9",
  url: PULL,
  title: "Fix the cart",
  links,
  since: AT,
  reason: "priv-reason in /home/priv-user/tree",
  concluded: "priv-concluded",
  decisions: [
    {
      key: "thread-1",
      kind: "thread",
      lines: ["## Question", "Keep the old name?"],
      question: "Keep the old name?",
      recommendation: "Keep it.",
      decisionClass: "scope",
      unread: "priv-unread",
      acted: {
        option: "Keep it",
        author: "mia",
        outcome: "refused",
        detail: "priv-detail",
      },
      questionRecord: {
        id: "q-1",
        version: "d-1",
        receiver: "drive@acme/secret#9",
        evidence: [
          { kind: "pull-request", label: "PR #7", url: PULL },
          { kind: "item", label: "acme/secret#9", url: FOREIGN },
        ],
        sent: {
          actor: "mia",
          authenticatedBy: "forge",
          at: AT,
          option: "Keep it",
          url: `${PULL}#issuecomment-1`,
        },
        receipt: { outcome: "refused", at: AT, detail: "priv-receipt" },
      },
    },
    {
      key: "checkout",
      kind: "finding",
      answer: {
        station: "drive",
        address: "drive@acme/alpha#7",
        on: "pull-request",
        repository: "acme/secret",
        framedBy: "dispatcher",
      },
      lines: ["priv-path holds the branch"],
      question: "Start in spite of priv-workspace?",
      recommendation: "priv-recommendation",
      decisionClass: null,
    },
  ],
  notified: { at: AT, outcome: "sent", workspace: "priv-notices" },
  workspace: "priv-workspace",
  workspaces: ["priv-other-workspace"],
  stuckRecord: "priv-record",
  covers: ["#3", "acme/secret#9"],
};

const session: LineSession = {
  record: "20261209-1",
  account: "priv-account",
  vendor: "priv-vendor",
  repo: "acme/alpha",
  stage: "rearm",
  target: "PR #7",
  pr: 7,
  item: null,
  url: PULL,
  title: "Fix the cart",
  createdAt: AT,
  launch: "alive",
  launchReason: "priv-launch",
  agent: { state: "working", since: AT },
  round: 2,
  samples: [],
  heartbeat: AT,
  passTimeoutSec: 60,
  workspace: "priv-workspace",
  replaces: "priv-replaced",
  episode: { observedAt: AT, resetAt: null, evidence: "priv-wall", last: true },
  nudge: { at: AT, delivery: "priv-delivery", detail: "priv-nudge" },
  drifting: "priv-drifting",
  waiting: null,
};

const ready: LineReady = {
  repo: "acme/alpha",
  pr: 7,
  url: PULL,
  title: "Fix the cart",
  links,
  head: "h7",
  place: "ready",
  lane: "merge-now",
  says: "ready to merge",
  act: null,
  waitingFor: null,
  command: null,
  withheld: null,
  requested: [],
  failing: [],
  failingOmitted: 0,
  conditions: [],
  unblocks: [],
  evidence: {
    priority: { value: "high", readAt: AT },
    releases: [
      { item: "#3", title: "Next step", url: null },
      { item: "acme/secret#9", title: "priv-title", url: FOREIGN },
    ],
    highRiskLines: 4,
    changedLines: 9,
    changedFiles: 2,
    areas: [{ key: "api", highRisk: true }],
    recheck: [],
    base: { branch: "main", head: "b1" },
    head: "h7",
    readyAt: AT,
    gaps: [],
  },
  since: AT,
};

const work: LineWork = {
  repo: "acme/alpha",
  pr: 7,
  item: "acme/secret#9",
  observedAt: AT,
  priority: null,
  head: "h7",
  areas: null,
  diff: null,
  rounds: [],
  roundsOmitted: 0,
  intervals: [],
  intervalsOmitted: false,
  gaps: [{ field: "areas", reason: "its files were not read" }],
};

/** A repository's line with one of everything private in it. */
function line(repo: string) {
  return {
    runId: "run-1",
    startedAt: AT,
    finishedAt: AT,
    plugin: "0.1.0",
    exitStatus: 0,
    repo: {
      slug: repo,
      path: `/home/priv-user/${repo}`,
      stages: ["drive"],
      refused: null,
      failedReads: [
        { record: "runtime", source: "priv-source", detail: "priv-detail" },
      ],
      notes: ["priv-note"],
      tracker: { adapter: "github", repository: "acme/secret" },
      priv_added_later: "priv-new-field",
    },
    sessions: [session],
    needs: [
      need,
      { ...need, cause: "account-sign-in", target: "priv-account" },
      { ...need, pr: null, target: "acme/secret#9", url: FOREIGN },
      {
        ...need,
        cause: "stalled",
        decisions: [],
        question: "Resume in priv-workspace?",
      },
    ],
    queue: [
      {
        source: "held",
        group: "held",
        repo,
        target: "#3",
        pr: null,
        item: "#3",
        url: null,
        title: "Next step",
        why: "priv-why",
        stale: false,
        assignedBy: null,
        hold: null,
        launch: { outcome: "held", detail: "priv-launch-detail" },
        overlap: {
          relation: "waits on overlap",
          item: "#3",
          on: [
            { kind: "pull request", ref: "#7", state: "open", url: PULL },
            {
              kind: "pull request",
              ref: "#8",
              state: "open",
              url: "https://github.com/acme/secret/pull/8",
            },
          ],
          count: 2,
          text: "priv-overlap",
        },
      },
    ],
    ready: [ready],
    carried: [],
    parks: [],
    settled: [
      {
        repo,
        targets: ["PR #7", "acme/secret#9"],
        cause: "parked",
        title: "Fix the cart",
        url: PULL,
        question: "Keep the old name?",
        at: AT,
        outcome: "left",
        by: "steward",
        who: "priv-steward-record",
        via: null,
        option: null,
        recommended: null,
        how: "priv-how",
        answer: null,
      },
      {
        repo,
        targets: ["#3"],
        cause: "stalled",
        title: "Next step",
        url: null,
        question: "Start in spite of priv-workspace?",
        at: AT,
        outcome: "left",
        by: "facts",
        who: null,
        via: null,
        option: null,
        recommended: null,
        how: "priv-how",
        answer: null,
      },
    ],
    answeredHolds: [],
    work: [work],
    capacity: { busy: BUSY, slots: SLOTS },
  };
}

const outcome = (repo: string, key: string, target: string) => ({
  kind: "ended",
  key,
  at: AT,
  repo,
  stage: "rearm",
  target,
  record: "priv-record",
  account: "priv-account",
  model: "priv-model",
  durationMs: 1200,
  rounds: 1,
  class: "converged",
  reason: "priv-reason",
  next: { address: "followup@acme/secret#9" },
  transcript: "/home/priv-user/transcript.jsonl",
  diagnostic: "/home/priv-user/diagnostic.json",
});

/** The records one repository of the host reports. */
function records(repo: string, from: number) {
  const bodies: Array<[string, string, object]> = [
    ["line", "latest", line(repo)],
    ["outcome", "ended priv-record", outcome(repo, "ended priv-1", "PR #7")],
    ["outcome", "defect priv", outcome(repo, "defect priv-2", "")],
    [
      "receipt",
      "run-1",
      {
        runId: "run-1",
        startedAt: AT,
        repo: { slug: repo, path: "priv-path" },
      },
    ],
    [
      "drive-ledger",
      "7",
      { pr: 7, round: 2, phase: "", driver: { host: "priv-driver" } },
    ],
    [
      "launch",
      "l-1",
      {
        id: "l-1",
        action: "rearm",
        pr: 7,
        item: null,
        createdAt: AT,
        account: "priv-account",
        report: { concluded: "priv-report" },
      },
    ],
    [
      "correspondence",
      "[7,1]",
      { pr: 7, id: 1, body: "Looks good", author: "mia", createdAt: AT },
    ],
  ];
  return bodies.map(([kind, key, body], i) => ({
    repository: repo,
    kind,
    key,
    generation: 0,
    revision: from + i,
    body,
  }));
}

const opened: HubSqlite[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});

/** A hub with two hosts, and one call of its feed as a viewer. */
async function hub() {
  const dir = mkdtempSync(join(tmpdir(), "jig-feed-scope-"));
  dirs.push(dir);
  const sqlite = openHubSqlite(join(dir, DATABASE_FILE));
  if (!sqlite.ok) throw new Error(sqlite.failure.reason);
  opened.push(sqlite.value);
  const storage = createStorage(sqlite.value.db, sqlite.value);
  const ports = { ...fakePorts(), storage, clock: { now: () => NOW } };
  const report = (host: string, repos: readonly string[]) =>
    runUnit(ports, { name: "seed", timeoutMs: 5_000 }, (ctx) =>
      storage.run(ctx, hostPartition(host), writeReport, {
        incarnation: "inc-1",
        now: NOW,
        records: repos.flatMap((repo, i) => records(repo, 1 + i * 100)),
      }),
    );
  const alpha = ["acme/alpha", "acme/secret"];
  await enrollHost(storage, HOST, "alpha-host", alpha, NOW);
  await enrollHost(storage, OTHER_HOST, "priv-host", ["acme/secret"], NOW);
  expect((await report(HOST, alpha)).ok).toBe(true);
  expect((await report(OTHER_HOST, ["acme/secret"])).ok).toBe(true);
  const handler = feedRoute({
    ports,
    grants: [
      { viewer: "owner@example.com", repositories: "all" },
      { viewer: "guest@example.com", repositories: ["acme/alpha"] },
    ],
    version: "0.1.0",
    health: () =>
      evaluateHealth({
        now: NOW,
        since: NOW - 60_000,
        jobs: [],
        hosts: [HOST, OTHER_HOST].map((host) => ({
          host,
          lastReportAt: NOW,
          cadenceMs: 120_000,
          graceMs: 60_000,
        })),
        sources: [{ source: "github", lastAt: NOW }],
        sinks: [],
        windows: metricWindows(() => NOW),
        budgets: [],
        spend: [],
        walks: [],
      }),
  });
  return async (viewer: string, op: string, params: object = {}) => {
    const answer = await runUnit(
      ports,
      { name: "feed", timeoutMs: 5_000 },
      (ctx) =>
        handler(ctx, {
          method: "POST",
          path: "/feed",
          query: {},
          credential: null,
          signatureHeaders: {},
          viewer: `${viewer}@example.com`,
          body: new TextEncoder().encode(JSON.stringify({ op, params })),
          receivedAt: NOW,
        }),
    );
    if (!answer.ok) throw new Error(answer.failure.reason);
    return {
      status: answer.value.status,
      text: answer.value.body,
      value: (JSON.parse(answer.value.body) as { value: unknown }).value,
    };
  };
}

/** A cursor before any report, so `changes` answers every record. */
const START = btoa(
  JSON.stringify({
    v: 1,
    foldVersion: FOLD_VERSION,
    hosts: {
      [HOST]: { incarnation: "inc-1", revision: 0 },
      [OTHER_HOST]: { incarnation: "inc-1", revision: 0 },
    },
  }),
).replaceAll("=", "");

const READS: ReadonlyArray<[string, object]> = [
  ["hello", {}],
  ["snapshot", {}],
  ["changes", { since: START }],
  ["log.rows", { fromMs: 0, toMs: NOW + 60_000 }],
  ["thread.get", { repo: "acme/alpha", pr: 7 }],
];

describe("a viewer granted a list of repositories", () => {
  test.each(READS)(
    "%s names no other repository and no fact of a machine",
    async (op, params) => {
      const feed = await hub();
      const owner = await feed("owner", op, params);
      const guest = await feed("guest", op, params);
      expect(guest.status).toBe(200);
      // The fixture holds what must stay behind: the fleet's viewer reads it.
      expect(owner.text).toContain(op === "hello" ? HOST_VERSION : "priv-");
      expect(guest.text).toContain("acme/alpha");
      for (const secret of [
        "priv-",
        "priv_",
        "/home/",
        "acme/secret",
        OTHER_HOST,
        String(BUSY),
        String(SLOTS),
        HOST_VERSION,
      ])
        expect(guest.text).not.toContain(secret);
    },
  );

  test("keeps the public facts, and counts only what was left", async () => {
    const feed = await hub();
    const { value } = await feed("guest", "snapshot");
    const { projections, records: sent } = value as {
      projections: HostRepoProjection[];
      records: FeedRecordEnvelope[];
    };
    expect(projections.map((p) => p.repository)).toEqual(["acme/alpha"]);
    const scoped = projections[0]?.line;
    expect(scoped?.needs).toHaveLength(2);
    expect(scoped?.needs[1]?.question).toBe("not shown to this viewer");
    expect(scoped?.needs[0]).toMatchObject({
      target: "PR #7",
      title: "Fix the cart",
      item: null,
      covers: ["#3"],
      links: { items: [{ key: "#3" }], prs: [] },
    });
    expect(scoped?.needs[0]?.decisions[0]).toMatchObject({
      question: "Keep the old name?",
      acted: { author: "mia", outcome: "refused" },
      questionRecord: {
        id: "q-1",
        version: "d-1",
        receiver: null,
        evidence: [{ label: "PR #7" }],
        sent: { actor: "mia" },
        receipt: { outcome: "refused" },
      },
    });
    expect(scoped?.queue[0]?.overlap).toMatchObject({
      on: [{ ref: "#7" }],
      count: 1,
    });
    expect(scoped?.ready[0]?.evidence?.releases).toEqual([
      { item: "#3", title: "Next step", url: null },
    ]);
    expect(scoped?.work?.[0]).toMatchObject({
      pr: 7,
      item: null,
      gaps: [{ field: "areas" }],
    });
    expect(scoped?.settled.map((e) => [e.targets, e.question])).toEqual([
      [["PR #7"], "Keep the old name?"],
      [["#3"], "not shown to this viewer"],
    ]);
    expect(scoped?.capacity).toBeUndefined();
    expect(sent.map((r) => r.kind).sort()).toEqual(["drive-ledger", "line"]);
  });

  test("reads the log's rows and their total of its own repositories only", async () => {
    const feed = await hub();
    const window = { fromMs: 0, toMs: NOW + 60_000 };
    const guest = await feed("guest", "log.rows", window);
    expect(guest.value).toMatchObject({
      rows: [{ target: "PR #7", class: "converged", next: null }],
      total: 1,
      truncated: false,
    });
    const owner = await feed("owner", "log.rows", window);
    expect(owner.value).toMatchObject({ total: 6 });
  });

  test("is refused a receipt, which the fleet's viewer reads", async () => {
    const feed = await hub();
    const guest = await feed("guest", "receipt.get", { run: "run-1" });
    expect(guest.status).toBe(403);
    expect(guest.text).toContain("receipt-refused");
    const owner = await feed("owner", "receipt.get", { run: "run-1" });
    expect(owner.status).toBe(200);
  });

  test("is told that the hub's own health was withheld, not that it is empty", async () => {
    const feed = await hub();
    const guest = await feed("guest", "hello");
    expect(guest.value).toMatchObject({
      health: { withheld: true, jobs: [], sinks: [] },
      viewer: { repositories: ["acme/alpha"] },
    });
    const owner = await feed("owner", "hello");
    expect((owner.value as { health: object }).health).not.toHaveProperty(
      "withheld",
    );
  });
});
