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

const MEBIBYTE = 1024 * 1024;

/** Who reports a batch, and when the Hub received it. */
export interface BatchReporter {
  /** Incomplete approval histories count against this credential. */
  readonly credentialId: string;
  readonly recordedAtMs: number;
}

/** What one credential may hold of histories the Hub cannot use yet. */
const PULL_BOUND = { pages: 1024, bytes: 8 * MEBIBYTE };
const PARTITION_BOUND = { pages: 4096, bytes: 32 * MEBIBYTE };
/** A snapshot that received no page for this long is abandoned. */
const ABANDONED_AFTER_MS = 86_400_000;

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
    observedAtMs?: unknown;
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
    observedAtMs: storedInteger(stored?.observedAtMs, "slice timestamp"),
  };
}

/** The newest connector observation of the pull that fences this snapshot. */
function supersededAt(
  tx: Queries,
  partition: string,
  prNumber: number,
  snapshotDigest: string,
  generationStart: number,
): number | undefined {
  const target = canonicalJson(["pull", prNumber]);
  const fence = first<{ latest: bigint | null }>(
    tx,
    sql`SELECT MAX(revision) AS latest FROM observation
    WHERE p=${partition} AND source='forge' AND revision>${generationStart}
    AND (event_id=${`connector:${target}`} OR
      (event_id=${target} AND json_extract(details,'$.trust')='connector'))
    AND COALESCE(
      CASE WHEN json_valid(details) THEN
        json_extract(details,'$.observation.approvalEvidence.historySnapshot.snapshotDigest')
      END,
      '')<>${snapshotDigest}`,
  );
  return fence && fence.latest !== null
    ? storedInteger(fence.latest, "superseding revision", 1)
    : undefined;
}

function generation(tx: Queries, partition: string, entity: string) {
  const range = first<{ start: bigint; latest: bigint }>(
    tx,
    sql`SELECT MIN(json_extract(body,'$.sourceRevision')) AS start,
      MAX(json_extract(body,'$.sourceRevision')) AS latest
    FROM event_record
    WHERE p=${partition} AND family='connector-slice' AND entity=${entity}`,
  );
  return {
    start: storedInteger(range?.start, "slice revision", 1),
    latest: storedInteger(range?.latest, "slice revision", 1),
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
  // A delayed page may complete the current snapshot only when no connector
  // observation of this pull superseded its generation. Pages of this snapshot
  // share its digest; any other connector observation after the earliest page
  // began the snapshot fences assembly. Pages newer than that observation stay,
  // so a fresh copy of the superseded ones can still complete the snapshot.
  const { start, latest } = generation(tx, partition, entity);
  const fence = supersededAt(
    tx,
    partition,
    observation.prNumber,
    snapshot.snapshotDigest,
    start,
  );
  if (fence !== undefined && fence < latest) {
    tx.run(sql`DELETE FROM event_record
    WHERE p=${partition} AND family='connector-slice' AND entity=${entity}
    AND json_extract(body,'$.sourceRevision')<${fence}`);
    return;
  }
  const pages = tx
    .all<{ body: string }>(
      sql`SELECT body FROM event_record
  WHERE p=${partition} AND family='connector-slice' AND entity=${entity}
  ORDER BY revision LIMIT 1024`,
    )
    .map(({ body }) => readPage(body));
  const events = pages.flatMap(({ evidence: { events } }) => events);
  const source = {
    forgeId: observation.sourceInstanceId,
    repoId: repositoryId,
    pullId: String(observation.prNumber),
  };
  const canonical = canonicalJson({ source, ...comparison(evidence), events });
  const digest = `sha256:${createHash("sha256").update(canonical).digest("hex")}`;
  if (digest !== snapshot.snapshotDigest) invalid();
  if (fence !== undefined) {
    releaseSnapshot(tx, partition, entity);
    return;
  }
  const observedAtMs = Math.max(...pages.map((page) => page.observedAtMs));
  if (
    !recordConnectorApprovals(tx, partition, {
      ...observation,
      observedAtMs,
      approvalEvidence: { ...evidence, events },
    })
  )
    invalid();
  releaseSnapshot(tx, partition, entity);
}

function releaseSnapshot(tx: Queries, partition: string, entity: string) {
  tx.run(sql`DELETE FROM event_record
  WHERE p=${partition} AND family='connector-slice' AND entity=${entity}`);
}

/**
 * Release the pages a newly accepted observation of their pull superseded.
 * Every retained page is older than it, so only its own history can continue.
 */
export function releaseSupersededPages(
  tx: Queries,
  partition: string,
  { prNumber, approvalEvidence }: ForgeObservation,
) {
  const current = approvalEvidence?.historySnapshot?.snapshotDigest ?? "";
  // The entity starts with the pull number followed by a comma. The next ASCII
  // character bounds that exact prefix in the primary index.
  tx.run(sql`DELETE FROM event_record
  WHERE p=${partition} AND family='connector-slice'
  AND entity>=${`[${prNumber},`} AND entity<${`[${prNumber}-`}
  AND json_extract(entity,'$[1]')<>${current}`);
}

/**
 * Release every snapshot abandoned by `recordedAtMs`. Run this before retaining
 * a batch's pages: a leftover page could otherwise refuse each later report of
 * its history. Ages count from the Hub's receipt of a page, since a connector
 * may deliver a page long after it observed it.
 */
export function releaseAbandonedPages(
  tx: Queries,
  partition: string,
  recordedAtMs: number,
) {
  tx.run(sql`DELETE FROM event_record
  WHERE p=${partition} AND family='connector-slice' AND entity IN (
    SELECT entity FROM event_record WHERE p=${partition} AND family='connector-slice'
    GROUP BY entity HAVING MAX(occurred_ms)<${recordedAtMs - ABANDONED_AFTER_MS})`);
}

function fits(
  used: Map<string, { pages: number; bytes: number }>,
  key: string,
  size: { pages: number; bytes: number },
  bound: { pages: number; bytes: number },
) {
  const prior = used.get(key);
  const pages = (prior?.pages ?? 0) + size.pages;
  const bytes = (prior?.bytes ?? 0) + size.bytes;
  return pages <= bound.pages && bytes <= bound.bytes
    ? { pages, bytes }
    : undefined;
}

/**
 * Keep each credential's most recently received snapshots that fit its bounds
 * and release the others.
 */
export function boundApprovalPages(tx: Queries, partition: string) {
  const snapshots = tx.all<{
    entity: string;
    pull: bigint;
    credential: string;
    pages: bigint;
    bytes: bigint;
  }>(sql`
  SELECT entity,json_extract(entity,'$[0]') AS pull,json_extract(entity,'$[2]') AS credential,
    COUNT(*) AS pages,SUM(octet_length(body)) AS bytes
  FROM event_record WHERE p=${partition} AND family='connector-slice'
  GROUP BY entity ORDER BY MAX(occurred_ms) DESC,entity`);
  const used = new Map<string, { pages: number; bytes: number }>();
  for (const { entity, pull, credential, ...stored } of snapshots) {
    const size = {
      pages: storedInteger(stored.pages, "retained approval pages", 1),
      bytes: storedInteger(stored.bytes, "retained approval bytes", 1),
    };
    const partitionKey = canonicalJson([credential]);
    const pullKey = canonicalJson([credential, Number(pull)]);
    const inPartition = fits(used, partitionKey, size, PARTITION_BOUND);
    const inPull = fits(used, pullKey, size, PULL_BOUND);
    if (inPartition && inPull) {
      used.set(partitionKey, inPartition);
      used.set(pullKey, inPull);
    } else {
      releaseSnapshot(tx, partition, entity);
    }
  }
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
// complete, digest-checked sequence enters the retained event history. Each
// credential assembles its own pages, so one cannot displace or contradict
// another's. Neither commit is part of the digest or of the pages' binding: a
// push leaves an unchanged history valid.
export function recordApprovalSlice(
  tx: Queries,
  partition: string,
  { credentialId, recordedAtMs }: BatchReporter,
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
  const entity = canonicalJson([
    observation.prNumber,
    snapshotDigest,
    credentialId,
  ]);
  const binding = canonicalJson([totalPages, comparison(evidence)]);
  const { sourceRevision, observedAtMs } = observation;
  const body = canonicalJson({ evidence, sourceRevision, observedAtMs });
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
 VALUES (${partition},'connector-slice',${entity},${page + 1},${binding},${recordedAtMs},${body})
 ON CONFLICT(p,family,entity,revision) DO UPDATE SET body=excluded.body,occurred_ms=excluded.occurred_ms`);
  if (retained + 1 === totalPages)
    assemble(tx, partition, entity, observation, repositoryId, evidence);
  return true;
}
