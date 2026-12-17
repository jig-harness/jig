import { expect, test } from "bun:test";
import example from "../../design/hub-protocol/fixtures/accepted/viewer-approval.json";
import {
  approvalHistorySnapshotDigest,
  hasCompleteApprovalHistorySnapshot,
} from "./hub-approval-evidence.ts";
import { checkSharedRuntimeSemantics } from "./hub-protocol-semantics.ts";

const snapshotSource = {
  forgeId: "github:example",
  pullId: "pull-1",
  repoId: "example/repository",
};

function rejected(payload: unknown) {
  expect(
    checkSharedRuntimeSemantics({ kind: "work.show", payload }).map(
      (v) => v.rule,
    ),
  ).toContain("viewer-approval-binding");
}

test("a same-head dismissal can leave both checks and approval outstanding", () => {
  expect(checkSharedRuntimeSemantics(example)).toEqual([]);
  const data = structuredClone(example.payload);
  data.approvalHistory.forgeDecision = "approved";
  rejected(data);
});

test("incomplete or expired observations cannot certify the only blocker", () => {
  const { row, serverTimeMs } = structuredClone(example.payload);
  row.approval.approvalWait = "only-blocker";
  row.ciStatus = "passed";
  row.checking = false;
  row.state = "waiting";
  row.mergeReadiness = "ready";
  (row as Record<string, unknown>).mergeableState = "clean";
  rejected({ row, serverTimeMs });
  row.approval.blockersComplete = true;
  expect(
    checkSharedRuntimeSemantics({ payload: { row, serverTimeMs } }),
  ).toEqual([]);
  row.approval.coverage = "partial";
  rejected({ row, serverTimeMs });
  row.approval.coverage = "complete";
  rejected({ row, serverTimeMs: row.approval.expiresAtMs });
});

test("pull identities on linked rows and merge targets agree with approvals", () => {
  const { row, serverTimeMs } = example.payload;
  const { approval } = row;
  const linked = { ...approval.target, pullId: "another", approval };
  for (const key of ["items", "updates", "rows"]) {
    rejected({ [key]: [{ linkedPulls: [linked] }], serverTimeMs });
  }
  const mergeTarget = { ...approval.target, baseSha: "d".repeat(40) };
  rejected({ row: { ...row, mergeTarget }, serverTimeMs });
});

test("forge approval can coexist with a missing human review of this head", () => {
  const { row, serverTimeMs } = structuredClone(example.payload);
  const { approval } = row;
  approval.forgeDecision = "approved";
  approval.jigRequirement = "pending";
  approval.jigReason = "review-witness";
  expect(
    checkSharedRuntimeSemantics({ payload: { row, serverTimeMs } }),
  ).toEqual([]);
  approval.jigRequirement = "satisfied";
  approval.approvalWait = "none";
  rejected({ row, serverTimeMs });
});

test("a dismissed approval cannot witness a current human review", () => {
  const payload = structuredClone(example.payload);
  payload.row.approval.humanHeadApproval = "present";
  rejected(payload);
});

test("approval freshness uses observed time and the server clock", () => {
  const { row, serverTimeMs } = structuredClone(example.payload);
  row.approval.expiresAtMs = row.approval.observedAtMs + 600_001;
  rejected({ row, serverTimeMs });
  row.approval.observedAtMs = serverTimeMs + 1;
  rejected({ row, serverTimeMs });
});

test("only-blocker excludes competing blockers on primary and linked pulls", () => {
  const { row, serverTimeMs } = structuredClone(example.payload);
  const { approval } = row;
  approval.approvalWait = "only-blocker";
  approval.blockersComplete = true;
  row.checking = false;
  row.state = "waiting";
  row.ciStatus = "passed";
  rejected({ row, serverTimeMs });
  row.mergeReadiness = "ready";
  rejected({ row: { ...row, blockerKinds: ["conflict"] }, serverTimeMs });
  for (const state of ["draft", "merged", "closed"]) {
    const linked = { ...approval.target, state, approval };
    rejected({ items: [{ linkedPulls: [linked] }], serverTimeMs });
  }
  for (const mergeableState of ["behind", "unknown"]) {
    rejected({
      row: { ...row, blockerKinds: [], mergeableState },
      serverTimeMs,
    });
  }
  expect(
    checkSharedRuntimeSemantics({
      payload: {
        row: {
          ...row,
          blockerKinds: ["review-needed"],
          mergeableState: "blocked",
        },
        serverTimeMs,
      },
    }),
  ).toEqual([]);
});

test("linked approvals bind the same revision as their own pull summary", () => {
  const { row, serverTimeMs } = structuredClone(example.payload);
  const linked = {
    ...row.approval.target,
    state: "open",
    linkSource: "dependency",
    mergeTarget: { ...row.approval.target },
    approval: { ...row.approval },
  };
  expect(
    checkSharedRuntimeSemantics({
      payload: { items: [{ linkedPulls: [linked] }], serverTimeMs },
    }),
  ).toEqual([]);
  linked.mergeTarget.evidenceRevision += 1;
  rejected({ items: [{ linkedPulls: [linked] }], serverTimeMs });
  delete (linked as Record<string, unknown>).mergeTarget;
  expect(
    checkSharedRuntimeSemantics({
      payload: { items: [{ linkedPulls: [linked] }], serverTimeMs },
    }),
  ).toEqual([]);
  linked.headSha = "e".repeat(40);
  rejected({ items: [{ linkedPulls: [linked] }], serverTimeMs });
  linked.headSha = row.approval.target.headSha;
  linked.baseRef = "other";
  rejected({ items: [{ linkedPulls: [linked] }], serverTimeMs });
  linked.pullId = "another";
  rejected({ items: [{ linkedPulls: [linked] }], serverTimeMs });
});

test("a redacted history may be partial beside a complete current summary", () => {
  const payload = structuredClone(example.payload);
  payload.approvalHistory.coverage = "partial";
  expect(checkSharedRuntimeSemantics({ kind: "work.show", payload })).toEqual(
    [],
  );
});

test("approval history snapshots mark only their final page complete", () => {
  const payload = structuredClone(example.payload);
  payload.approvalHistory.coverage = "partial";
  const history = payload.approvalHistory as Record<string, unknown>;
  history.historySnapshot = {
    snapshotDigest: "sha256:" + "1".repeat(64),
    page: 1,
    totalPages: 2,
    complete: true,
  };
  expect(checkSharedRuntimeSemantics({ kind: "work.show", payload })).toEqual(
    [],
  );
  (history.historySnapshot as Record<string, unknown>).complete = false;
  expect(
    checkSharedRuntimeSemantics({ kind: "work.show", payload }).map(
      (violation) => violation.rule,
    ),
  ).toContain("approval-history-snapshot");
  history.historySnapshot = {
    snapshotDigest: "sha256:" + "1".repeat(64),
    page: 0,
    totalPages: 1,
    complete: true,
  };
  history.coverage = "complete";
  expect(
    checkSharedRuntimeSemantics({ kind: "work.show", payload }).map(
      (violation) => violation.rule,
    ),
  ).toContain("approval-history-snapshot");
});

test("approval history waits for every consistent retained page", () => {
  const first = structuredClone(example.payload.approvalHistory) as Record<
    string,
    unknown
  >;
  const second = structuredClone(first);
  first.coverage = "partial";
  second.coverage = "partial";
  first.historySnapshot = {
    snapshotDigest: "sha256:" + "2".repeat(64),
    page: 0,
    totalPages: 2,
    complete: false,
  };
  second.historySnapshot = {
    snapshotDigest: "sha256:" + "2".repeat(64),
    page: 1,
    totalPages: 2,
    complete: true,
  };
  const events = first.events as unknown[];
  first.events = events.slice(0, 3);
  second.events = events.slice(3);
  const completeDigest = approvalHistorySnapshotDigest(snapshotSource, [
    first,
    second,
  ]);
  (first.historySnapshot as Record<string, unknown>).snapshotDigest =
    completeDigest;
  (second.historySnapshot as Record<string, unknown>).snapshotDigest =
    completeDigest;
  expect(hasCompleteApprovalHistorySnapshot(snapshotSource, [second])).toBe(
    false,
  );
  expect(
    hasCompleteApprovalHistorySnapshot(snapshotSource, [second, first]),
  ).toBe(true);
  const conflicting = structuredClone(first);
  conflicting.events = [];
  expect(
    hasCompleteApprovalHistorySnapshot(snapshotSource, [
      first,
      conflicting,
      second,
    ]),
  ).toBe(false);
  const reordered = structuredClone(second);
  reordered.events = [...(reordered.events as unknown[])].reverse();
  expect(
    hasCompleteApprovalHistorySnapshot(snapshotSource, [first, reordered]),
  ).toBe(false);
  (second.historySnapshot as Record<string, unknown>).totalPages = 3;
  expect(
    hasCompleteApprovalHistorySnapshot(snapshotSource, [first, second]),
  ).toBe(false);
});

test("approval history snapshot retention is bounded and canonicalizes omissions", () => {
  const first = structuredClone(example.payload.approvalHistory) as Record<
    string,
    unknown
  >;
  first.coverage = "partial";
  first.historySnapshot = {
    snapshotDigest: "sha256:" + "3".repeat(64),
    page: 0,
    totalPages: 1,
    complete: true,
  };
  delete first.baseRef;
  delete first.forgeDecision;
  expect(approvalHistorySnapshotDigest(snapshotSource, [first])).toMatch(
    /^sha256:[a-f0-9]{64}$/,
  );
  expect(
    hasCompleteApprovalHistorySnapshot(
      snapshotSource,
      Array.from({ length: 1025 }, () => first),
    ),
  ).toBe(false);
});

test("approval snapshot digests ignore object property insertion order", () => {
  const first = structuredClone(example.payload.approvalHistory) as Record<
    string,
    unknown
  >;
  const reordered = Object.fromEntries(
    Object.entries(first).reverse(),
  ) as Record<string, unknown>;
  expect(approvalHistorySnapshotDigest(snapshotSource, [reordered])).toBe(
    approvalHistorySnapshotDigest(snapshotSource, [first]),
  );
});
