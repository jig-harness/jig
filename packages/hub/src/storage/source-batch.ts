import type { IntakeAcceptedReply } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { recordConnectorApprovals } from "./connector-approvals.ts";
import { recordConnectorTrackerHistory } from "./connector-history.ts";
import {
  changed,
  first,
  HubStorageError,
  type Mutate,
  type Queries,
  safeInteger,
  unchanged,
} from "./connection.ts";
import {
  type SourceObservation,
  sourceKeys,
  sourceOperations,
} from "./source.ts";

type EvidenceAssignments =
  IntakeAcceptedReply["payload"]["assignedEvidenceRevisions"];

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

function recordHistoryAndReadRevision(
  tx: Queries,
  partition: string,
  input: SourceObservation,
): EvidenceAssignments[number] {
  const validHistory =
    input.kind === "forge"
      ? recordConnectorApprovals(tx, partition, input.observation)
      : input.kind !== "tracker" ||
        recordConnectorTrackerHistory(tx, partition, input.observation);
  if (!validHistory)
    throw new HubStorageError("invalid-input", "invalid connector history");

  const { target } = sourceKeys(input);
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
    evidenceRevision: safeInteger(fence.latest, "source evidence revision", 1),
  };
}

function applyObservations(
  tx: Queries,
  partition: string,
  observations: readonly SourceObservation[],
  assignments: EvidenceAssignments,
) {
  const source = sourceOperations(tx, (candidate, locks, decide) => {
    if (candidate !== partition || locks.length !== 0)
      throw new HubStorageError("invalid-input", "mixed source partitions");
    return decide(tx);
  });
  for (const input of observations) {
    if (input.trust !== "connector")
      throw new HubStorageError(
        "invalid-input",
        "expected connector observation",
      );
    const decision = source.recordSourceObservation(input);
    if (!decision.ok) return decision;
    if (decision.changed)
      assignments.push(recordHistoryAndReadRevision(tx, partition, input));
  }
  return assignments.length === 0 ? unchanged : changed;
}

const invalidInput = { ok: false, code: "invalid-input" } as const;

export function sourceBatchOperations(mutate: Mutate) {
  return {
    /** Commit connector observations and all their invalidations together. */
    recordConnectorBatch(
      observations: readonly SourceObservation[],
      checkGrant: () => void,
    ) {
      const firstInput = observations[0];
      if (!firstInput) return invalidInput;
      try {
        const { partition } = sourceKeys(firstInput);
        const assignedEvidenceRevisions: EvidenceAssignments = [];
        const result = mutate(partition, ["directory"], (tx) => {
          checkGrant();
          return applyObservations(
            tx,
            partition,
            observations,
            assignedEvidenceRevisions,
          );
        });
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
          return invalidInput;
        throw error;
      }
    },
  };
}
