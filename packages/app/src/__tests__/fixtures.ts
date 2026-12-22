import type {
  ViewerBatchReply,
  ViewerHealthSummary,
  ViewerHelloReply,
  ViewerRowUpdate,
  ViewerSnapshotReply,
} from "@jig/protocol/contract";

export const NOW = 1_765_900_500_000;
export const scope = {
  grantRevision: 11,
  grantExpiresAtMs: NOW + 3_600_000,
  scopeDigest: `sha256:${"a".repeat(64)}`,
  serverTimeMs: NOW,
};
export const hello: ViewerHelloReply["payload"] = {
  ...scope,
  instanceId: "hub",
  principalId: "viewer",
  principalKind: "human",
  fleetScope: "none",
  capabilities: ["work.read", "work.operate"],
};
const health: ViewerHealthSummary = {
  quarantineActive: false,
  activeHosts: 0,
  degradedSources: [],
  escalatedEffects: 0,
};
export const ready: ViewerRowUpdate = {
  workId: "w7",
  repoId: "example/app",
  hostId: null,
  prNumber: 7,
  title: "Keep source-only work visible",
  state: "ready-to-merge",
  evidenceRevision: 9,
  updatedAtMs: NOW,
  checking: false,
  mergeReadiness: "ready",
  readinessExpiresAtMs: NOW + 600_000,
  mergeCommand: "merge command",
  mergeTarget: {
    forgeId: "forge",
    repoId: "example/app",
    pullId: "pull7",
    prNumber: 7,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    baseRef: "main",
    evidenceRevision: 9,
  },
};
export const checking: ViewerRowUpdate = {
  workId: ready.workId,
  repoId: ready.repoId,
  prNumber: 7,
  hostId: null,
  title: ready.title ?? "Pull request",
  state: "checking",
  checking: true,
  mergeReadiness: "checking",
  evidenceRevision: 10,
  updatedAtMs: NOW + 1,
  mergeCommand: null,
};
export const snapshot: ViewerSnapshotReply["payload"] = {
  ...scope,
  streamSeq: 20,
  cursor: "feed-start",
  rows: [ready],
  inbox: [],
  health,
  page: {
    hasMore: false,
    nextCursor: null,
    limit: 50,
    watermarkRevision: 20,
    totalEstimate: 1,
  },
};
export const heartbeat: ViewerBatchReply["payload"] = {
  ...scope,
  streamSeq: snapshot.streamSeq,
  cursor: snapshot.cursor,
  updates: [],
  removals: [],
};
export const firstPart: ViewerBatchReply["payload"] = {
  ...heartbeat,
  streamSeq: 21,
  batchId: "b".repeat(32),
  batchPart: 1,
  batchTotal: 2,
  cursor: null,
  updates: [checking],
};
