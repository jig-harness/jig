import { createHash } from "node:crypto";
import {
  type ApprovalEvidence,
  type ForgeObservation,
  isApprovalEvidence,
} from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import {
  first,
  HubStorageError,
  type Queries,
  storedInteger,
} from "./connection.ts";
import {
  recordConnectorApprovals,
  validHistory,
} from "./connector-approvals.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";

function invalid(): never {
  throw new HubStorageError(
    "invalid-input",
    "invalid connector approval snapshot",
  );
}

function comparison(evidence: ApprovalEvidence) {
  return {
    baseRef: evidence.baseRef,
    forgeDecision: evidence.forgeDecision,
    requirementsDigest: evidence.requirementsDigest ?? null,
  };
}

function readPage(body: string) {
  const stored = parseStoredJson(body) as {
    evidence?: unknown;
    sourceRevision?: unknown;
  } | null;
  const page = stored?.evidence;
  if (!isApprovalEvidence(page) || !page.historySnapshot)
    throw new HubStorageError(
      "invalid-database",
      "invalid stored approval page",
    );
  return {
    evidence: page,
    sourceRevision: storedInteger(stored?.sourceRevision, "slice revision", 1),
  };
}

function assemble(
  tx: Queries,
  partition: string,
  entity: string,
  observation: ForgeObservation,
  repositoryId: string,
  evidence: ApprovalEvidence,
) {
  const snapshot = evidence.historySnapshot;
  if (!snapshot) return invalid();
  const pages = tx.all<{ body: string; occurred_ms: bigint }>(sql`
  SELECT body,occurred_ms FROM event_record
  WHERE p=${partition} AND family='connector-slice' AND entity=${entity}
  ORDER BY revision LIMIT 1024`);
  const slices = pages.map(({ body }) => readPage(body));
  const events = slices.flatMap((slice) => slice.evidence.events);
  const source = {
    forgeId: observation.sourceInstanceId,
    repoId: repositoryId,
    pullId: String(observation.prNumber),
  };
  const canonical = canonicalJson({ source, ...comparison(evidence), events });
  const digest = `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
  if (digest !== snapshot.snapshotDigest) invalid();
  // A delayed page may complete the current snapshot only when no connector
  // observation of this pull superseded its generation. Pages of this snapshot
  // share its digest; any other connector observation after the earliest page
  // began the snapshot fences assembly.
  const generationStart = Math.min(
    ...slices.map((slice) => slice.sourceRevision),
  );
  const target = canonicalJson(["pull", observation.prNumber]);
  if (
    first(
      tx,
      sql`SELECT 1 FROM observation
    WHERE p=${partition} AND source='forge' AND revision>${generationStart}
    AND (event_id=${`connector:${target}`} OR
      (event_id=${target} AND json_extract(details,'$.trust')='connector'))
    AND COALESCE(
      CASE WHEN json_valid(details) THEN
        json_extract(details,'$.observation.approvalEvidence.historySnapshot.snapshotDigest')
      END,
      '')<>${snapshot.snapshotDigest}
    LIMIT 1`,
    )
  )
    return;
  const observedAtMs = Math.max(
    ...pages.map((page) =>
      storedInteger(page.occurred_ms, "snapshot timestamp"),
    ),
  );
  if (
    !recordConnectorApprovals(tx, partition, {
      ...observation,
      observedAtMs,
      approvalEvidence: { ...evidence, events },
    })
  )
    invalid();
}

function retainedPages(
  tx: Queries,
  partition: string,
  entity: string,
  page: number,
  binding: string,
  evidence: ApprovalEvidence,
  sourceRevision: number,
) {
  const existing = first<{
    binding: string;
    duplicate: string | null;
    pages: bigint;
  }>(
    tx,
    sql`
   SELECT binding,MAX(CASE WHEN revision=${page + 1} THEN body END) AS duplicate,COUNT(*) AS pages
   FROM event_record WHERE p=${partition} AND family='connector-slice' AND entity=${entity}
   GROUP BY binding`,
  );
  if (existing && existing.binding !== binding) invalid();
  if (existing?.duplicate) {
    const previous = readPage(existing.duplicate);
    if (canonicalJson(previous.evidence) !== canonicalJson(evidence)) invalid();
    if (previous.sourceRevision >= sourceRevision) return undefined;
    return Number(existing.pages) - 1;
  }
  return Number(existing?.pages ?? 0);
}

// Save untrusted slices before applying the outer revision fence. Only the
// complete, digest-checked sequence enters the retained event history.
export function recordApprovalSlice(
  tx: Queries,
  partition: string,
  observation: ForgeObservation,
  repositoryId: string,
): boolean {
  const evidence = observation.approvalEvidence;
  const snapshot = evidence?.historySnapshot;
  if (
    !evidence ||
    !snapshot ||
    !validHistory(evidence, observation.observedAtMs)
  )
    return invalid();
  const { snapshotDigest, totalPages, page } = snapshot;
  const entity = canonicalJson([observation.prNumber, snapshotDigest]);
  const binding = canonicalJson([
    totalPages,
    comparison(evidence),
    observation.headSha,
    observation.baseSha,
  ]);
  const { sourceRevision } = observation;
  const body = canonicalJson({ evidence, sourceRevision });
  const retained = retainedPages(
    tx,
    partition,
    entity,
    page,
    binding,
    evidence,
    sourceRevision,
  );
  if (retained === undefined) return false;
  tx.run(sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
 VALUES (${partition},'connector-slice',${entity},${page + 1},${binding},${observation.observedAtMs},${body})
 ON CONFLICT(p,family,entity,revision) DO UPDATE SET body=excluded.body,occurred_ms=excluded.occurred_ms`);
  if (retained + 1 === totalPages)
    assemble(tx, partition, entity, observation, repositoryId, evidence);
  return true;
}
