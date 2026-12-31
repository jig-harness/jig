// Scope: the actual Hub Inbox entry emitted for each escalated effect kind.
import { expect, test } from "bun:test";
import {
  createInboxItems,
  type InboxStorage,
} from "../../packages/hub/src/adapters/viewer/inbox-items.ts";
import type { ViewerAccess } from "../../packages/hub/src/core/viewer/ports.ts";
import type { WorkItem } from "../../packages/hub/src/storage/index.ts";
import { effectsPart1 } from "../../packages/protocol/src/contract/definitions/effects-1.ts";
import type {
  EffectKind,
  EffectTarget,
} from "../../packages/protocol/src/contract/entry.ts";
import { launch, pullRequest, push } from "./hub-effects-fixture.ts";

const repo = { repositoryId: "1001", repoId: "example/app", trackerWork: true };
const machine = "machine-1";
const work: WorkItem = {
  workId: "issue:example:1001:12",
  open: true,
  changedAtMs: 1,
  controls: [],
  item: {
    kind: "issue",
    partition: "tracker:example",
    repositoryId: repo.repositoryId,
    issueKey: "12",
    title: "Export report",
  } as WorkItem["item"],
};
const access: ViewerAccess = {
  instanceId: "hub",
  principalId: "viewer",
  principalKind: "human",
  audience: "browser",
  grantRevision: 1,
  grantExpiresAtMs: 1_000,
  scopeDigest: "grant",
  repositories: [repo.repoId],
  capabilities: ["work.read"],
  fleetScope: "all",
  teamIds: [],
  visibleHostIds: [machine],
};

const effects = {
  launch: [launch.target, "Agent launch"],
  "git.push": [push.target, "Branch push"],
  "forge.write": [pullRequest.target, "Draft pull request"],
  "tracker.write": [
    {
      action: "assign",
      sourceInstanceId: "tracker",
      itemId: "12",
      assignee: null,
      bodyDigest: pullRequest.target.bodyDigest,
      bindingAuthorityGeneration: 1,
    },
    "Issue assignment",
  ],
  "pr.merge": [
    {
      repo: repo.repoId,
      prNumber: 12,
      expectedHeadSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      mergeMethod: "squash",
      bindingAuthorityGeneration: 1,
    },
    "Pull request merge",
  ],
} as const satisfies Record<EffectKind, readonly [EffectTarget, string]>;

test("the Hub emits the known shapes for escalated effects", () => {
  expect(Object.keys(effects).toSorted()).toEqual(
    [...effectsPart1.effectKind.enum].toSorted(),
  );
  for (const effectKind of effectsPart1.effectKind.enum) {
    const [target, lead] = effects[effectKind];
    const storage: InboxStorage = {
      workItem: () => work,
      *prepareItems() {
        // This read starts from escalations alone.
      },
      escalatedEffects: () => ["effect-1"],
      describedEffect: (reservationId) => ({
        reservationId,
        invocationId: "invocation-1",
        state: "escalated",
        workId: work.workId,
        hostId: machine,
        hostRevoked: false,
        attempt: 1,
        handedOverAtMs: 1,
        target,
        effectKind,
      }),
      needsPersonMergeWishes: () => [],
      hasLiveMergeWish: () => false,
      inboxCandidateWorkIds: () => [],
      dashboardUnfinishedWork: () => ({
        members: new Set(),
        managedPulls: { members: [], inbox: [], needsFreshSource: false },
      }),
    };
    const { items } = createInboxItems({ storage, repositories: [repo] }).items(
      access,
      [repo.repositoryId],
      2,
    );
    expect(
      items.map((item) => ({
        id: item.inboxId,
        summary: item.summary,
        category: item.category,
      })),
    ).toEqual([
      {
        id: "effect:effect-1",
        summary: `${lead} outcome unknown for #12 · Export report`,
        category: "escalated-effect",
      },
    ]);
  }
});
