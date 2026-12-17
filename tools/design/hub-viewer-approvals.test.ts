import { expect, test } from "bun:test";
import example from "../../design/hub-protocol/fixtures/accepted/viewer-approval.json";
import { checkSharedRuntimeSemantics } from "./hub-protocol-semantics.ts";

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
});
