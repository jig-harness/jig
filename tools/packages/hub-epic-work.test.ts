import { expect, test } from "bun:test";
import {
  type BoundRepository,
  workRows,
} from "../../packages/hub/src/adapters/viewer/work-rows.ts";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
import type { WorkItem } from "../../packages/hub/src/storage/index.ts";
import { repoPartition } from "../../packages/hub/src/storage/records.ts";
import { issueTarget } from "../../packages/hub/src/intake/targets.ts";
import type { TrustedReadCommit } from "../../packages/hub/src/storage/source-model.ts";
import {
  FOREIGN_REPO_ID,
  FORGE,
  ISSUE_PARTITION,
  openIntakeStorage,
  REPO_ID,
} from "./hub-intake-fixture.ts";

const HOME = String(REPO_ID);
const OTHER = String(FOREIGN_REPO_ID);
const WHEN = 1_798_000_000_000;
const partition = ISSUE_PARTITION;
const workId = `issue:${FORGE}:${HOME}:1`;
const parent = { partition, target: issueTarget(HOME, "1") };
const child = { partition, target: issueTarget(OTHER, "2") };
const message = "Epic work is complete.";
const repositories = [
  { repositoryId: HOME, repoId: "example/work" },
  { repositoryId: OTHER, repoId: "example/other" },
];

function access(...repositories: string[]): ViewerAccess {
  return {
    instanceId: "hub",
    principalId: "viewer",
    principalKind: "human",
    audience: "browser",
    grantRevision: 1,
    grantExpiresAtMs: WHEN + 300_000,
    scopeDigest: "test-scope",
    repositories,
    capabilities: [],
    fleetScope: "none",
    teamIds: [],
    visibleHostIds: [],
  };
}

function fixture(bindings: readonly BoundRepository[] = repositories) {
  const local = openIntakeStorage();
  const { storage } = local;
  const rows = workRows({
    storage: {
      linkedItems: () => ({ links: [], unseenBlocker: false, published: [] }),
    },
    repositories: bindings,
  });
  const captured = storage.captureSourceTarget(parent);
  const read = {
    captured,
    sourceUpdatedAtMs: WHEN,
    coverage: "complete",
    reads: [
      {
        kind: "tracker",
        verifiedRepositoryId: HOME,
        observation: {
          sourceInstanceId: FORGE,
          namespace: HOME,
          itemId: "1",
          state: "open",
          title: "Complete the epic",
          observedAtMs: WHEN,
          parentIssueId: null,
          issueLabels: ["epic"],
        },
      },
    ],
    epicWork: {
      complete: true,
      summary: "1:1",
      children: [{ namespace: OTHER, issueId: "2" }],
    },
  } satisfies TrustedReadCommit;
  return {
    storage,
    read,
    reason(viewer: ViewerAccess, facts: Partial<WorkItem> = {}) {
      const item = storage.sourceItem(partition, parent.target);
      return (
        item &&
        rows.rowOf(
          {
            workId,
            item,
            open: true,
            changedAtMs: WHEN,
            controls: [],
            ...facts,
          },
          viewer,
          WHEN,
        )?.reason
      );
    },
    [Symbol.dispose]() {
      local[Symbol.dispose]();
    },
  };
}

test("shows completion only to viewers who may see all child repositories", () => {
  using world = fixture();
  expect(world.storage.recordTrustedRead(world.read)).toMatchObject({
    ok: true,
  });
  expect(world.reason(access("example/work", "example/other"))).toContain(
    message,
  );
  expect(world.reason(access("example/work"))).not.toContain(message);
});

test("the paused-lane reason fits even when another hold explanation is long", () => {
  using world = fixture();
  expect(world.storage.recordTrustedRead(world.read)).toMatchObject({
    ok: true,
  });
  const reason = world.reason(access("example/work"), {
    holdLabel: "x".repeat(240),
    order: { pausedLane: "tactical", remaining: 1, evidenceRevision: 1 },
  });
  expect(reason).toContain("the Tactical priority lane is paused.");
  expect(reason?.length).toBeLessThanOrEqual(256);
});

test("an open offer supersedes a stored priority pause", () => {
  using world = fixture();
  expect(world.storage.recordTrustedRead(world.read)).toMatchObject({
    ok: true,
  });
  const reason = world.reason(access("example/work"), {
    offeredUntilMs: WHEN + 60_000,
    order: { pausedLane: "tactical", remaining: 1, evidenceRevision: 1 },
  });
  expect(reason ?? "").not.toContain("priority lane is paused");
});

test("a connector grant does not reveal completion of a native child with the same repository ID", () => {
  using world = fixture([
    ...repositories,
    {
      repositoryId: OTHER,
      repoId: "example/connector",
      workPartition: repoPartition("connector", OTHER),
      trackerWork: false,
    },
  ]);
  expect(world.storage.recordTrustedRead(world.read)).toMatchObject({
    ok: true,
  });
  expect(
    world.reason(access("example/work", "example/connector")),
  ).not.toContain(message);
  expect(world.reason(access("example/work", "example/other"))).toContain(
    message,
  );
});

test("a child delivery withdraws the proof and fences an in-flight epic read", () => {
  using world = fixture();
  const { storage, read } = world;
  expect(storage.recordTrustedRead(read)).toMatchObject({ ok: true });
  const next = { ...read, captured: storage.captureSourceTarget(parent) };
  expect(
    storage.recordWebhookDelivery({
      ...child,
      authenticatedIdentity: "child-reopened",
      bodyDigest: `sha256:${"a".repeat(64)}`,
      receivedAtMs: WHEN + 1,
    }),
  ).toMatchObject({ ok: true });
  expect(storage.pendingSourceRefreshes(partition, 10, WHEN + 1)).toEqual(
    expect.arrayContaining([expect.objectContaining(parent)]),
  );
  expect(world.reason(access("example/work", "example/other"))).not.toContain(
    message,
  );
  expect(storage.recordTrustedRead(next)).toMatchObject({
    ok: false,
    code: "stale-evidence",
  });
});

test("an unchanged listing requires no census, while a changed child summary does", () => {
  using world = fixture();
  const { storage, read } = world;
  const listing = {
    partition,
    namespace: HOME,
    since: storage.listingStart(partition),
    complete: false,
    nowMs: WHEN,
  };
  const entry = { itemId: "1", updatedAtMs: WHEN, labels: ["epic"] };
  expect(storage.recordTrustedRead(read)).toMatchObject({ ok: true });
  expect(
    storage.issuesToRead({
      ...listing,
      since: storage.listingStart(partition),
      issues: [{ ...entry, epicSummary: "1:1" }],
    }),
  ).toEqual([]);
  expect(
    storage.issuesToRead({
      ...listing,
      since: storage.listingStart(partition),
      issues: [{ ...entry, epicSummary: "1:0" }],
    }),
  ).toEqual([expect.objectContaining(parent)]);
});

test("a poll that finds a reopened child withdraws completion even with a partial child read", () => {
  using world = fixture();
  const { storage, read } = world;
  expect(storage.recordTrustedRead(read)).toMatchObject({ ok: true });
  const reader = access("example/work", "example/other");
  expect(world.reason(reader)).toContain(message);
  expect(
    storage.recordTrustedRead({
      captured: storage.captureSourceTarget(child),
      sourceUpdatedAtMs: WHEN + 1,
      coverage: "partial",
      reads: [
        {
          kind: "tracker",
          verifiedRepositoryId: OTHER,
          observation: {
            sourceInstanceId: FORGE,
            namespace: OTHER,
            itemId: "2",
            state: "open",
            observedAtMs: WHEN + 1,
            parentIssueRef: {
              trackerInstanceId: FORGE,
              namespace: HOME,
              issueId: "1",
              issueKey: "1",
            },
          },
        },
      ],
    }),
  ).toMatchObject({ ok: true });
  expect(world.reason(reader)).not.toContain(message);
});

test("an unchanged listing retries an unconfirmed epic once its hold ends", () => {
  using world = fixture();
  const { storage, read } = world;
  const retryAtMs = WHEN + 300_000;
  const due = (nowMs: number) =>
    storage.issuesToRead({
      partition,
      namespace: HOME,
      since: storage.listingStart(partition),
      issues: [
        {
          itemId: "1",
          updatedAtMs: WHEN,
          labels: ["epic"],
          epicSummary: "1:1",
        },
      ],
      complete: false,
      nowMs,
    });
  const unconfirmed = { summary: "1:1", complete: false, retryAtMs };
  expect(
    storage.recordTrustedRead({ ...read, epicWork: unconfirmed }),
  ).toMatchObject({ ok: true });
  expect(due(retryAtMs - 1)).toEqual([]);
  expect(due(retryAtMs)).toEqual([expect.objectContaining(parent)]);
  const { epicWork, ...issueOnly } = read;
  expect(
    storage.recordTrustedRead({
      ...issueOnly,
      coverage: "partial",
      captured: storage.captureSourceTarget(parent),
    }),
  ).toMatchObject({ ok: true });
  expect(due(retryAtMs)).toEqual([expect.objectContaining(parent)]);

  // A conclusive read that finds unfinished work clears the retry as well.
  expect(
    storage.recordTrustedRead({
      ...read,
      captured: storage.captureSourceTarget(parent),
      epicWork: { ...epicWork, complete: false },
    }),
  ).toMatchObject({ ok: true });
  expect(due(retryAtMs)).toEqual([]);
});

test.each(["first", "later"] as const)(
  "a reopening delivery fences a newly discovered child on the %s read",
  (reading) => {
    using world = fixture();
    const { storage, read } = world;
    if (reading === "later") {
      expect(
        storage.recordTrustedRead({
          ...read,
          epicWork: {
            complete: true,
            summary: "1:1",
            children: [{ namespace: HOME, issueId: "3" }],
          },
        }),
      ).toMatchObject({ ok: true });
    }
    const inFlight = { ...read, captured: storage.captureSourceTarget(parent) };
    // Delivery and read can have the same timestamp.
    expect(
      storage.recordWebhookDelivery({
        ...child,
        authenticatedIdentity: "new-child-reopened",
        bodyDigest: `sha256:${"b".repeat(64)}`,
        receivedAtMs: WHEN,
      }),
    ).toMatchObject({ ok: true });
    expect(storage.recordTrustedRead(inFlight)).toMatchObject({
      ok: false,
      code: "stale-evidence",
    });
    expect(
      storage.recordTrustedRead({
        ...inFlight,
        captured: storage.captureSourceTarget(parent),
        epicWork: { ...read.epicWork, summary: "1:0", complete: false },
      }),
    ).toMatchObject({ ok: true });
    expect(world.reason(access("example/work", "example/other"))).not.toContain(
      message,
    );
  },
);

test("a listed type is read when it differs from the kept one, or the kept one was unread", () => {
  using world = fixture();
  const { storage, read } = world;
  const listing = {
    partition,
    namespace: HOME,
    complete: false,
    nowMs: WHEN,
  };
  const entry = { itemId: "1", updatedAtMs: WHEN, labels: ["epic"] };
  const toRead = (issueType: string | null, epicType = false) =>
    storage.issuesToRead({
      ...listing,
      since: storage.listingStart(partition),
      issues: [
        {
          ...entry,
          epicSummary: "1:1",
          issueType,
          ...(epicType ? { epicType } : {}),
        },
      ],
    });
  const keep = (fields: Partial<TrustedReadCommit>) =>
    expect(
      storage.recordTrustedRead({
        ...read,
        captured: storage.captureSourceTarget(parent),
        ...fields,
      }),
    ).toMatchObject({ ok: true });
  expect(storage.recordTrustedRead(read)).toMatchObject({ ok: true });
  // A type never kept is read only when it makes the issue an epic.
  expect(toRead("Task")).toEqual([]);
  expect(toRead("Epic", true)).toEqual([expect.objectContaining(parent)]);
  keep({ issueType: "Task" });
  expect(storage.sourceItem(partition, parent.target)?.issueType).toBe("Task");
  expect(toRead("Task")).toEqual([]);
  expect(toRead("Epic", true)).toEqual([expect.objectContaining(parent)]);
  keep({ issueType: "Epic" });
  expect(toRead("Epic", true)).toEqual([]);
  expect(toRead("Task")).toEqual([expect.objectContaining(parent)]);
  keep({ issueTypeUnread: true });
  expect(storage.sourceItem(partition, parent.target)).toMatchObject({
    issueTypeUnread: true,
  });
  expect(
    storage.sourceItem(partition, parent.target)?.issueType,
  ).toBeUndefined();
  expect(toRead("Task")).toEqual([expect.objectContaining(parent)]);
});
