import { closingNeverRead } from "./closing-unread.ts";
import { checkHistory } from "./connector-coverage.ts";
import type { IntakeAcceptedReply } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { recordConnectorApprovals } from "./connector-approvals.ts";
import { recordConnectorTrackerHistory } from "./connector-history.ts";
import {
  type ApprovalPages,
  approvalPages,
  boundApprovalPages,
  recordApprovalSlice,
  releaseAbandonedPages,
  releaseSupersededPages,
} from "./connector-snapshots.ts";
import {
  first,
  HubStorageError,
  identifier,
  type Queries,
  storedInteger,
} from "./connection.ts";
import type { ConnectorRequest, ConnectorWriter } from "./connector-write.ts";
import {
  comparePriorObservation,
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

function retainApprovalPage(pages: ApprovalPages, { input }: BatchMember) {
  if (
    input.kind === "forge" &&
    input.observation.approvalEvidence?.historySnapshot !== undefined
  )
    recordApprovalSlice(pages, input.observation, input.repositoryId);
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
  reporter: { readonly credentialId: string; readonly recordedAtMs: number },
  members: readonly BatchMember[],
) {
  const assignedEvidenceRevisions: EvidenceAssignments = [];
  const source = sourceOperations(tx, (candidate, locks, decide) => {
    if (candidate !== partition || locks.length !== 0)
      throw new HubStorageError("invalid-input", "mixed source partitions");
    return decide(tx);
  });
  const pages = approvalPages(tx, partition, reporter);
  for (const member of members) {
    retainApprovalPage(pages, member);
    // Late pages and independently revised events can fill retained history.
    // Only a new outer observation can dispute the current projection.
    const prior = comparePriorObservation(tx, member.input);
    if (prior === "repeat") continue;
    const history = checkHistory(
      tx,
      partition,
      member.target,
      member.input,
      prior === "stale",
    );
    const decision = source.recordSourceObservation(history.effective);
    if (!decision.ok) return decision;
    history.record();
    if (!recordObservationHistory(tx, member))
      throw new HubStorageError("invalid-input", "invalid connector history");
    if (!decision.changed) continue;
    closingNeverRead(tx, member, reporter.recordedAtMs);
    assignedEvidenceRevisions.push(readRevision(tx, member));
    if (member.input.kind === "forge")
      releaseSupersededPages(pages, member.input.observation);
  }
  releaseAbandonedPages(pages);
  boundApprovalPages(pages);
  const acceptedCount = assignedEvidenceRevisions.length;
  return {
    ok: true,
    payload: {
      acceptedCount,
      ignoredStaleCount: members.length - acceptedCount,
      assignedEvidenceRevisions,
    },
  } as const;
}

/** Read a whole batch, whose members must share one source partition. */
function connectorBatch(observations: readonly SourceObservation[]) {
  const members = observations.map(batchMember);
  const partition = members[0]?.partition;
  if (!partition || members.some((member) => member.partition !== partition))
    throw new HubStorageError("invalid-input", "mixed source partitions");
  return {
    partition,
    apply: (tx: Queries, reporter: Parameters<typeof applyObservations>[2]) =>
      applyObservations(tx, partition, reporter, members),
  };
}

export interface BatchRequest extends ConnectorRequest {
  /** Incomplete approval histories count against this credential. */
  readonly credentialId: string;
}

const OPERATION = {
  tracker: "OP-SRC-05",
  forge: "OP-SRC-06",
  ci: "OP-SRC-07",
} as const;

export function sourceBatchOperations(write: ConnectorWriter) {
  return {
    /** Commit connector observations, all their invalidations and the reply
     * together. A batch whose observations were all stale keeps its reply too. */
    async recordConnectorBatch(
      request: BatchRequest,
      observations: readonly SourceObservation[],
      checkGrant: () => void,
    ) {
      const { credentialId } = request;
      identifier(credentialId);
      const { partition, apply } = connectorBatch(observations);
      return await write<IntakeAcceptedReply["payload"]>({
        operation: OPERATION[observations[0]?.kind ?? "tracker"],
        replyKind: "intake.accepted",
        partition,
        request,
        checkGrant,
        decide(tx, recordedAtMs) {
          const applied = apply(tx, { credentialId, recordedAtMs });
          return applied.ok
            ? { ok: true, payload: { ...applied.payload, recordedAtMs } }
            : applied;
        },
      });
    },
  };
}
