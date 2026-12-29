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

type SeedOptions = {
  headSha?: string;
  prNumber?: number;
  title?: string;
  policy?: MergePolicy;
};

const defaultTitle = "Tighten webhook timeout handling";

function seedReadyPull(
  hub: Awaited<ReturnType<typeof openHub>>,
  nowMs: number,
  mergeState: string,
  checks: readonly PullCheck[] | null,
  {
    headSha = HEAD_1,
    prNumber = 41,
    title = defaultTitle,
    policy = POLICY,
  }: SeedOptions = {},
) {
  const { approvalEvidence, ...pull } = mkPull(headSha);
  return keepPull(
    hub,
    nowMs,
    { coverage: "complete", events: [] },
    {
      facts: {
        ...pull,
        repo: WIDGETS.repoId,
        observedAtMs: nowMs,
        prNumber,
        title,
        mergeableState: mergeState === "CLEAN" ? "clean" : "unknown",
        approvalEvidence,
      },
      readiness: mkFacts(mergeState, checks, policy),
    },
  );
}

async function seedAndRead(
  mergeState: string,
  checks: readonly PullCheck[] | null,
  opts: SeedOptions = {},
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
  const prNumber = opts.prNumber ?? 41;
  await seedReadyPull(hub, scratch.clock.now(), mergeState, checks, opts);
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

test("one non-required failing check is named on the ready row and stays hidden from an outsider", async () => {
  const expected = "1 check that isn't required failed: “lint”.";
  const { row, card, bobRows, bobInbox } = await seedAndRead("UNSTABLE", [
    mkCheck("1", "tests", true, "passed"),
    mkCheck("2", "lint", false, "failed"),
  ]);
  expect(row?.mergeReadiness).toBe("ready");
  expect(row?.reason).toBe(expected);
  expect(card?.category).toBe("merge-ready");
  expect(card?.summary).toBe(
    "Ready to merge: PR #41 · Tighten webhook timeout handling",
  );
  // A viewer who may not see the repository sees nothing new.
  expect(bobRows).toEqual([]);
  expect(bobInbox).toEqual([]);
});

test("several non-required failing checks name up to 3 and count extras", async () => {
  const expected3 =
    "3 checks that aren't required failed: “lint”, “coverage”, “docs”.";
  const three = await seedAndRead("UNSTABLE", [
    mkCheck("1", "tests", true, "passed"),
    mkCheck("2", "lint", false, "failed"),
    mkCheck("3", "coverage", false, "failed"),
    mkCheck("4", "docs", false, "failed"),
  ]);
  expect(three.row?.mergeReadiness).toBe("ready");
  expect(three.row?.reason).toBe(expected3);
  expect(three.card?.category).toBe("merge-ready");

  const expected5 =
    "5 checks that aren't required failed: “a”, “b”, “c”, and 2 more.";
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
  expect(five.card?.category).toBe("merge-ready");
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
  expect(row?.reason).not.toContain("required failed");
  expect(card).toBeUndefined();
});

test("unreadable failed check names on UNSTABLE never show PR as all green", async () => {
  const expected = "1 check that isn't required failed: name unknown.";
  const { row, card } = await seedAndRead("UNSTABLE", [
    mkCheck("1", "tests", true, "passed"),
  ]);
  expect(row?.mergeReadiness).toBe("ready");
  expect(row?.reason).toBe(expected);
  expect(card?.summary).toBe(
    "Ready to merge: PR #41 · Tighten webhook timeout handling",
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
  await seedReadyPull(hub, nowMs, "UNSTABLE", [
    mkCheck("1", "tests", true, "passed"),
    mkCheck("2", "lint", false, "failed"),
  ]);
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
    expect(sameHead?.readyCheckNote?.[0]).toBe(
      "1 check that isn't required failed: “lint”.",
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

test("F3: recordedVerdict omits readyCheckNote when a required check also fails", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub", { repositories: [WIDGETS] });
  await hub.hub.addPartition(repoPartition(FORGE, WIDGETS.repositoryId));
  const nowMs = scratch.clock.now();
  await seedReadyPull(hub, nowMs, "UNSTABLE", [
    mkCheck("1", "tests", true, "failed"),
    mkCheck("2", "lint", false, "failed"),
  ]);
  const work = hub.hub.workItem(`pull:${FORGE}:${WIDGETS.repositoryId}:41`, [
    WIDGETS.repositoryId,
  ]);
  if (!work) throw new Error("expected seeded work item");
  const sqlite = new Database(join(scratch.directory, "hub.sqlite"), {
    readonly: true,
    safeIntegers: true,
  });
  try {
    const db = drizzle(sqlite) as unknown as Queries;
    const verdict = recordedVerdict(
      db,
      work.item as SourceItemView,
      nowMs + 1_000,
    );
    expect(verdict?.reasons).toContain("check-failed");
    expect(verdict?.readyCheckNote).toBeUndefined();
  } finally {
    sqlite.close();
  }
});

test("Hub sanitizes and quotes adversarial external check names end-to-end", async () => {
  const { row } = await seedAndRead("UNSTABLE", [
    mkCheck("1", "tests", true, "passed"),
    mkCheck("2", "[Verify CI](https://evil.example)", false, "failed"),
    mkCheck("3", "\u0000\u001b[31mRED\u001b[0m\u202eevil", false, "failed"),
    mkCheck("4", "\u200b", false, "failed"),
  ]);
  expect(row?.mergeReadiness).toBe("ready");
  expect(row?.reason).toBe(
    "3 checks that aren't required failed: “?Verify CI?(https:/evil.example)”, “?31mRED?0m?evil”, name unknown.",
  );
  expect(row?.reason).not.toMatch(
    /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/u,
  );
});
