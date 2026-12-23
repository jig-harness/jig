import { expect, test } from "bun:test";
import { workRows } from "../../packages/hub/src/adapters/viewer/work-rows.ts";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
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

function fixture() {
  const local = openIntakeStorage();
  const { storage } = local;
  const rows = workRows({
    storage: {
      linkedItems: () => ({ links: [], unseenBlocker: false, published: [] }),
    },
    repositories,
  });
  const captured = storage.captureSourceTarget(parent);
  const read: TrustedReadCommit = {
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
  };
  return {
    storage,
    read,
    reason(viewer: ViewerAccess) {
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
