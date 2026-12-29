import { headChecks } from "../../packages/hub/src/core/pull-readiness.ts";
import { join } from "node:path";
// Scope: Hub readiness, storage recovery, Work rows, Inbox cards, and repo
// visibility for ready-to-merge pull requests with failing non-required checks.
import { expect, test } from "bun:test";
import type { ViewerSnapshotReply } from "../../packages/protocol/src/contract/entry.ts";
import {
  judgePull,
  type MergePolicy,
  type PullCheck,
  type PullReadinessFacts,
} from "../../packages/hub/src/core/pull-readiness.ts";
import { recordedVerdict } from "../../packages/hub/src/storage/pull-readiness.ts";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import type { Queries } from "../../packages/hub/src/storage/connection.ts";
import {
  repoPartition,
  type SourceItemView,
} from "../../packages/hub/src/storage/index.ts";
import { enrollmentScratch, openHub } from "./hub-enrollment-fixture.ts";
import { askSnapshot } from "./hub-viewer-inbox-fixture.ts";
import { asAlice, terms } from "./hub-viewer-requests.ts";
import { FORGE, keepPull, SECRETS, WIDGETS } from "./hub-work-fixture.ts";

const HEAD_1 = "1".repeat(40);
const HEAD_2 = "2".repeat(40);
const BASE_SHA = "b".repeat(40);

const POLICY: MergePolicy = {
  revision: BASE_SHA,
  requiredChecks: ["tests"],
  reviewerApp: null,
  reviewerPattern: null,
  reviewWitness: null,
  holdLabels: [],
};

const mkCheck = (
  id: string,
  name: string,
  required: boolean,
  status: PullCheck["status"],
  startedAtMs = 1_700_000_000_000,
): PullCheck => ({
  id,
  kind: "CheckRun",
  name,
  app: "github-actions",
  required,
  status,
  startedAtMs,
  reviewSkipped: false,
});

const mkPull = (headSha = HEAD_1) => ({
  sourceInstanceId: FORGE,
  repo: WIDGETS.repositoryId,
  mergeableState: "clean" as const,
  prNumber: 41,
  state: "open" as const,
  isDraft: false,
  headSha,
  baseSha: BASE_SHA,
  pullLabels: [] as string[],
  unresolvedThreadCount: 0,
  observedAtMs: 1_700_000_000_000,
  approvalEvidence: {
    baseRef: "main",
    forgeDecision: "none" as const,
    coverage: "complete" as const,
    events: [],
  },
});

const mkFacts = (
  mergeState: string,
  checks: readonly PullCheck[] | null,
  policy: MergePolicy = POLICY,
): PullReadinessFacts => ({
  points: [],
  policy,
  checks,
  mergeable: "MERGEABLE",
  mergeState,
  threadsComplete: true,
  reviewedHead: false,
});

async function seedAndRead(
  mergeState: string,
  checks: readonly PullCheck[] | null,
  opts: {
    headSha?: string;
    prNumber?: number;
    title?: string;
    policy?: MergePolicy;
  } = {},
) {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub", {
    repositories: [WIDGETS, SECRETS],
  });
  for (const repo of [WIDGETS, SECRETS])
    await hub.hub.addPartition(repoPartition(FORGE, repo.repositoryId));
  await hub.admin.allowViewer(terms);
  await hub.admin.allowViewer({
    ...terms,
    viewer: "front:bob@example.com",
    repositories: [SECRETS.repoId],
  });
  const nowMs = scratch.clock.now();
  const prNumber = opts.prNumber ?? 41;
  const headSha = opts.headSha ?? HEAD_1;
  const title = opts.title ?? "Tighten webhook timeout handling";
  await keepPull(
    hub,
    nowMs,
    { coverage: "complete", events: [] },
    {
      facts: {
        prNumber,
        headSha,
        baseSha: BASE_SHA,
        state: "open",
        isDraft: false,
        pullLabels: [],
        unresolvedThreadCount: 0,
        title,
        mergeableState: mergeState === "CLEAN" ? "clean" : "unknown",
        approvalEvidence: {
          baseRef: "main",
          forgeDecision: "none",
          coverage: "complete",
          events: [],
        },
      },
      readiness: mkFacts(mergeState, checks, opts.policy ?? POLICY),
    },
  );
  const workId = `pull:${FORGE}:${WIDGETS.repositoryId}:${prNumber}`;
  const aliceSnap = await askSnapshot(hub, {}, asAlice);
  expect(aliceSnap.status).toBe(200);
  const alicePayload =
    aliceSnap.payload as unknown as ViewerSnapshotReply["payload"];
  const row = alicePayload.rows.find((r) => r.workId === workId);
  const card = alicePayload.inbox.find((item) => item.workId === workId);

  const bobSnap = await askSnapshot(
    hub,
    {},
    { ...asAlice, "x-jig-viewer": "Bob@Example.com" },
  );
  expect(bobSnap.status).toBe(200);
  const bobPayload =
    bobSnap.payload as unknown as ViewerSnapshotReply["payload"];
  return {
    row,
    card,
    bobRows: bobPayload.rows,
    bobInbox: bobPayload.inbox,
  };
}

test("clean ready pull request has no failed-check note", async () => {
  const { row, card } = await seedAndRead("CLEAN", [
    mkCheck("1", "tests", true, "passed"),
    mkCheck("2", "lint", false, "passed"),
  ]);
  expect(row?.mergeReadiness).toBe("ready");
  expect(row?.reason).toBeUndefined();
  expect(card?.category).toBe("merge-ready");
  expect(card?.summary).toBe(
    "Ready to merge: PR #41 · Tighten webhook timeout handling",
  );
});

test("one non-required failing check keeps PR ready and names it in Work and Inbox; outsider sees nothing", async () => {
  const expected =
    "Ready to merge. One check failed that isn't required: lint.";
  const { row, card, bobRows, bobInbox } = await seedAndRead("UNSTABLE", [
    mkCheck("1", "tests", true, "passed"),
    mkCheck("2", "lint", false, "failed"),
  ]);
  expect(row?.mergeReadiness).toBe("ready");
  expect(row?.reason).toBe(expected);
  expect(card?.category).toBe("merge-ready");
  expect(card?.summary).toBe(
    `${expected} — PR #41 · Tighten webhook timeout handling`,
  );
  // A viewer who may not see the repository sees nothing new.
  expect(bobRows).toEqual([]);
  expect(bobInbox).toEqual([]);
});

test("several non-required failing checks name up to 3 and count extras", async () => {
  const expected3 =
    "Ready to merge. 3 checks failed that aren't required: lint, coverage, docs.";
  const three = await seedAndRead("UNSTABLE", [
    mkCheck("1", "tests", true, "passed"),
    mkCheck("2", "lint", false, "failed"),
    mkCheck("3", "coverage", false, "failed"),
    mkCheck("4", "docs", false, "failed"),
  ]);
  expect(three.row?.mergeReadiness).toBe("ready");
  expect(three.row?.reason).toBe(expected3);
  expect(three.card?.summary).toBe(
    `${expected3} — PR #41 · Tighten webhook timeout handling`,
  );

  const expected5 =
    "Ready to merge. 5 checks failed that aren't required: a, b, c, and 2 more.";
  const five = await seedAndRead("UNSTABLE", [
    mkCheck("1", "tests", true, "passed"),
    mkCheck("2", "a", false, "failed"),
    mkCheck("3", "b", false, "failed"),
    mkCheck("4", "c", false, "failed"),
    mkCheck("5", "d", false, "failed"),
    mkCheck("6", "e", false, "failed"),
  ]);
  expect(five.row?.mergeReadiness).toBe("ready");
  expect(five.row?.reason).toBe(expected5);
  expect(five.card?.summary).toBe(
    `${expected5} — PR #41 · Tighten webhook timeout handling`,
  );
});

test("a required failing check stays blocked and never receives the non-required note", async () => {
  const verdict = judgePull(
    mkPull(),
    mkFacts("UNSTABLE", [mkCheck("1", "tests", true, "failed")]),
    true,
  );
  expect(verdict.reasons).toContain("check-failed");
  expect(verdict.failedChecks).toEqual(["tests"]);
  expect(verdict.readyCheckNote).toBeUndefined();

  const { row, card } = await seedAndRead("UNSTABLE", [
    mkCheck("1", "tests", true, "failed"),
  ]);
  expect(row?.mergeReadiness).toBe("blocked");
  expect(row?.reason).toContain("Waiting for a failed check to be repaired.");
  expect(row?.reason).not.toContain("isn't required");
  expect(card).toBeUndefined();
});

test("unreadable failed check names on UNSTABLE never show PR as all green", async () => {
  const expected =
    "Ready to merge. A check failed that isn't required, and its name is not known.";
  const { row, card } = await seedAndRead("UNSTABLE", [
    mkCheck("1", "tests", true, "passed"),
  ]);
  expect(row?.mergeReadiness).toBe("ready");
  expect(row?.reason).toBe(expected);
  expect(card?.summary).toBe(
    `${expected} — PR #41 · Tighten webhook timeout handling`,
  );

  // When the rollup itself could not be read, Hub stays checking (not ready).
  const unread = await seedAndRead("UNSTABLE", null);
  expect(unread.row?.mergeReadiness).toBe("checking");
  expect(unread.card).toBeUndefined();
});

test("a non-required check still running is not mislabeled as failed even when UNSTABLE", async () => {
  const { row, card } = await seedAndRead("UNSTABLE", [
    mkCheck("1", "tests", true, "passed"),
    mkCheck("2", "lint", false, "pending"),
  ]);
  expect(row?.mergeReadiness).toBe("ready");
  expect(row?.reason).toBeUndefined();
  expect(card?.summary).toBe(
    "Ready to merge: PR #41 · Tighten webhook timeout handling",
  );
});

test("a red non-required check on an older head or superseded run never leaks onto the current head", async () => {
  // 1. Superseded failed attempt on the same head
  const superseded = await seedAndRead("CLEAN", [
    mkCheck("1", "tests", true, "passed", 1_700_000_000_000),
    mkCheck("2", "lint", false, "failed", 1_700_000_000_000),
    mkCheck("3", "lint", false, "passed", 1_700_000_060_000),
  ]);
  expect(superseded.row?.mergeReadiness).toBe("ready");
  expect(superseded.row?.reason).toBeUndefined();

  // 2. Direct storage headSha guard (older-head mutant test):
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub", { repositories: [WIDGETS] });
  await hub.hub.addPartition(repoPartition(FORGE, WIDGETS.repositoryId));
  const nowMs = scratch.clock.now();
  await keepPull(
    hub,
    nowMs,
    { coverage: "complete", events: [] },
    {
      facts: {
        prNumber: 41,
        headSha: HEAD_1,
        baseSha: BASE_SHA,
        state: "open",
        isDraft: false,
        pullLabels: [],
        unresolvedThreadCount: 0,
        title: "Tighten webhook timeout handling",
        approvalEvidence: {
          baseRef: "main",
          forgeDecision: "none",
          coverage: "complete",
          events: [],
        },
      },
      readiness: mkFacts("UNSTABLE", [
        mkCheck("1", "tests", true, "passed"),
        mkCheck("2", "lint", false, "failed"),
      ]),
    },
  );
  const work = hub.hub.workItem(`pull:${FORGE}:${WIDGETS.repositoryId}:41`, [
    WIDGETS.repositoryId,
  ]);
  if (!work) throw new Error("expected seeded work item");
  const item = work.item as SourceItemView;
  const sqlite = new Database(join(scratch.directory, "hub.sqlite"), {
    readonly: true,
    safeIntegers: true,
  });
  try {
    const db = drizzle(sqlite) as unknown as Queries;
    const sameHead = recordedVerdict(db, item, nowMs + 1_000);
    const movedHead = recordedVerdict(
      db,
      { ...item, headSha: HEAD_2 },
      nowMs + 1_000,
    );
    expect(sameHead?.readyCheckNote).toBe(
      "Ready to merge. One check failed that isn't required: lint.",
    );
    expect(movedHead?.readyCheckNote).toBeUndefined();
  } finally {
    sqlite.close();
  }
});

test("headChecks excludes required and policy-required checks from optional", () => {
  const byFlag = headChecks(
    mkFacts("UNSTABLE", [
      mkCheck("1", "tests", true, "failed"),
      mkCheck("2", "lint", false, "failed"),
    ]),
  );
  expect(byFlag?.optional.map((c) => c.name)).toEqual(["lint"]);

  const byPolicy = headChecks({
    ...mkFacts("UNSTABLE", [
      mkCheck("1", "tests", false, "failed"),
      mkCheck("2", "lint", false, "failed"),
    ]),
    policy: {
      ...POLICY,
      requiredChecks: ["tests"],
    },
  });
  expect(byPolicy?.optional.map((c) => c.name)).toEqual(["lint"]);
});
