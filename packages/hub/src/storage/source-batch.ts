import { checkHistory } from "./connector-coverage.ts";
import type { IntakeAcceptedReply } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { recordConnectorApprovals } from "./connector-approvals.ts";
import { recordConnectorTrackerHistory } from "./connector-history.ts";
import {
  boundApprovalPages,
  recordApprovalSlice,
  releaseSupersededPages,
} from "./connector-snapshots.ts";
import {
  changed,
  first,
  HubStorageError,
  identifier,
  type Mutate,
  type Queries,
  refuse,
  storedInteger,
  unchanged,
} from "./connection.ts";
import {
  type SourceObservation,
  sourceKeys,
  sourceOperations,
} from "./source.ts";

type EvidenceAssignments =
  IntakeAcceptedReply["payload"]["assignedEvidenceRevisions"];

interface BatchMember {
  readonly input: SourceObservation;
  readonly partition: string;
  readonly target: string;
}

function batchMember(input: SourceObservation): BatchMember {
  if (input.trust !== "connector")
    throw new HubStorageError(
      "invalid-input",
      "expected connector observation",
    );
  const { partition, target } = sourceKeys(input);
  return { input, partition, target };
}

function subjectId(source: SourceObservation): string {
  switch (source.kind) {
    case "tracker":
      return source.observation.itemId;
    case "forge":
      return String(source.observation.prNumber);
    case "ci":
      return source.observation.runId;
  }
}

function retainApprovalPage(
  tx: Queries,
  credentialId: string,
  { partition, input }: BatchMember,
): boolean {
  return (
    input.kind === "forge" &&
    input.observation.approvalEvidence?.historySnapshot !== undefined &&
    recordApprovalSlice(
      tx,
      partition,
      credentialId,
      input.observation,
      input.repositoryId,
    )
  );
}

function recordObservationHistory(
  tx: Queries,
  { input, partition }: BatchMember,
): boolean {
  switch (input.kind) {
    case "forge":
      return (
        input.observation.approvalEvidence?.historySnapshot !== undefined ||
        recordConnectorApprovals(tx, partition, input.observation)
      );
    case "tracker":
      return recordConnectorTrackerHistory(tx, partition, input.observation);
    case "ci":
      return true;
  }
}

function readRevision(
  tx: Queries,
  { input, partition, target }: BatchMember,
): EvidenceAssignments[number] {
  const fence = first<{ latest: bigint }>(
    tx,
    sql`
    SELECT latest FROM source_fence WHERE p=${partition} AND target=${target}
  `,
  );
  if (!fence)
    throw new HubStorageError(
      "invalid-database",
      "source write did not create its watermark",
    );
  return {
    subjectId: subjectId(input),
    evidenceRevision: storedInteger(fence.latest, "source_fence.latest", 1),
  };
}

function applyObservations(
  tx: Queries,
  partition: string,
  credentialId: string,
  members: readonly BatchMember[],
  assignments: EvidenceAssignments,
) {
  const source = sourceOperations(tx, (candidate, locks, decide) => {
    if (candidate !== partition || locks.length !== 0)
      throw new HubStorageError("invalid-input", "mixed source partitions");
    return decide(tx);
  });
  let retainedPage = false;
  for (const member of members) {
    if (retainApprovalPage(tx, credentialId, member)) retainedPage = true;
    const history = checkHistory(tx, partition, member.target, member.input);
    const decision = source.recordSourceObservation(history.effective);
    if (!decision.ok) return decision;
    history.record();
    if (!recordObservationHistory(tx, member))
      throw new HubStorageError("invalid-input", "invalid connector history");
    if (!decision.changed) continue;
    assignments.push(readRevision(tx, member));
    if (member.input.kind === "forge")
      releaseSupersededPages(tx, partition, member.input.observation);
  }
  const releasedPages = boundApprovalPages(
    tx,
    partition,
    Math.max(...members.map(({ input }) => input.observation.observedAtMs)),
  );
  return retainedPage || releasedPages || assignments.length > 0
    ? changed
    : unchanged;
}

interface InvalidInputFailure {
  readonly ok: false;
  readonly code: "invalid-input";
  readonly cause?: unknown;
}

function invalidInput(cause?: unknown): InvalidInputFailure {
  return cause === undefined
    ? { ok: false, code: "invalid-input" }
    : { ok: false, code: "invalid-input", cause };
}

export function sourceBatchOperations(mutate: Mutate) {
  return {
    /**
     * Commit connector observations and all their invalidations together. The
     * pages of an incomplete approval history count against `credentialId`.
     */
    recordConnectorBatch(
      observations: readonly SourceObservation[],
      checkGrant: () => void,
      credentialId: string,
    ) {
      try {
        identifier(credentialId);
        const members = observations.map(batchMember);
        const partition = members[0]?.partition;
        if (
          !partition ||
          members.some((member) => member.partition !== partition)
        )
          return invalidInput();
        const assignedEvidenceRevisions: EvidenceAssignments = [];
        // The storage writer wraps whatever a decision throws, so a refused
        // grant rolls the transaction back as a decision and is rethrown here.
        let grantRefusal: unknown;
        const grantHolds = () => {
          try {
            checkGrant();
            return true;
          } catch (error) {
            grantRefusal = error;
            return false;
          }
        };
        const result = mutate(partition, ["directory"], (tx) => {
          if (!grantHolds()) return refuse("grant-stale");
          const decision = applyObservations(
            tx,
            partition,
            credentialId,
            members,
            assignedEvidenceRevisions,
          );
          if (decision.ok && !grantHolds()) return refuse("grant-stale");
          return decision;
        });
        if (grantRefusal !== undefined) throw grantRefusal;
        if (!result.ok) return result;
        const acceptedCount = assignedEvidenceRevisions.length;
        return {
          ok: true as const,
          payload: {
            acceptedCount,
            ignoredStaleCount: observations.length - acceptedCount,
            assignedEvidenceRevisions,
          },
        };
      } catch (error) {
        if (error instanceof HubStorageError && error.code === "invalid-input")
          return invalidInput(error);
        throw error;
      }
    },
  };
}
