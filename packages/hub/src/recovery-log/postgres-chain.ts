import { failure, success } from "./integrity.ts";
import {
  EMPTY_RECOVERY_CHECKPOINT,
  type ReadRecoveryTail,
  type RecoveryCheckpoint,
  type RecoveryResult,
} from "./port.ts";

/** What one statement verifies at most. Each statement has its own time limit,
 * so the log's length never decides whether a start finishes: a longer log
 * takes more statements, not a longer one. */
const pageEntries = 10_000;
const pageBytes = 64 * 1024 * 1024;
const smallestBigint = "-9223372036854775808";

const faults = [
  "history-gap",
  "unsupported-version",
  "payload-missing",
  "payload-digest-mismatch",
  "entry-digest-mismatch",
] as const;

interface ChainPage {
  through: bigint | null;
  digest: string | null;
  fault: string | null;
  fault_seq: bigint | null;
}

/** Verifies the next page after `previous` where the rows are, so no entry
 * crosses the network. The entry digest covers only the payload's digest, so
 * the payload's own bytes are hashed beside it. Each condition is `IS NOT TRUE`:
 * a comparison that yields NULL is a fault. */
function verifyPage(
  query: Bun.TransactionSQL,
  { instanceId, partition, coordinatorFenceToken, localHead }: ReadRecoveryTail,
  previous: RecoveryCheckpoint,
) {
  // The first page has no lower bound, so an entry below the first is found.
  const after = previous.seq === 0 ? smallestBigint : String(previous.seq);
  // The fields every entry of this partition starts its digest with.
  const constantFields = ["jig-recovery-entry-v1", instanceId, partition]
    .map((field) => `${Buffer.byteLength(field)}:${field}`)
    .join("");
  // The lateral join reads each payload by its key, whatever the statistics say.
  return query<ChainPage[]>`
    WITH page AS (
      SELECT entry.*, payload.bytes
      FROM public.recovery_entry AS entry
      LEFT JOIN LATERAL (
        SELECT stored.bytes FROM public.recovery_payload AS stored
        WHERE stored.instance_id = entry.instance_id AND stored.digest = entry.payload_digest
        LIMIT 1
      ) AS payload ON true
      WHERE entry.instance_id = ${instanceId} AND entry.p = ${partition}
        AND entry.seq > ${after}::bigint AND entry.seq <= ${localHead.seq}::bigint
      ORDER BY entry.seq LIMIT ${pageEntries}::integer
    ), budget AS (
      SELECT page.*, row_number() OVER running AS slot,
        sum(octet_length(page.bytes)::bigint) OVER running AS page_bytes
      FROM page WINDOW running AS (ORDER BY page.seq ROWS UNBOUNDED PRECEDING)
    ), hashed AS (
      SELECT seq, prev_seq, prev_digest, entry_digest, version,
        coordinator_fence_token BETWEEN 1 AND ${coordinatorFenceToken}::bigint AS fenced,
        bytes IS NOT NULL AS stored,
        payload_digest = 'sha256:' || encode(sha256(bytes), 'hex') AS payload_matches,
        entry_digest = 'sha256:' || encode(sha256(convert_to(
          ${constantFields}::text
          || octet_length(coordinator_fence_token::text) || ':' || coordinator_fence_token
          || octet_length(seq::text) || ':' || seq
          || octet_length(prev_seq::text) || ':' || prev_seq
          || octet_length(prev_digest) || ':' || prev_digest
          || octet_length(version::text) || ':' || version
          || octet_length(convert_to(op_id, 'UTF8')) || ':' || op_id
          || octet_length(convert_to(coalesce('s' || retry_key, 'n'), 'UTF8')) || ':' || coalesce('s' || retry_key, 'n')
          || octet_length(payload_digest) || ':' || payload_digest
          || octet_length(convert_to(decided_transition, 'UTF8')) || ':' || decided_transition,
          'UTF8'
        )), 'hex') AS entry_matches
      FROM budget WHERE slot = 1 OR page_bytes IS NULL OR page_bytes <= ${pageBytes}::bigint
    ), linked AS (
      SELECT *,
        lag(seq, 1, ${previous.seq}::bigint) OVER (ORDER BY seq) AS before_seq,
        lag(entry_digest, 1, ${previous.digest}::text) OVER (ORDER BY seq) AS before_digest
      FROM hashed
    ), checked AS (
      SELECT seq, before_seq, entry_digest, CASE
        WHEN (seq = before_seq + 1 AND prev_seq = before_seq) IS NOT TRUE THEN 'history-gap'
        WHEN (version = 1) IS NOT TRUE THEN 'unsupported-version'
        WHEN stored IS NOT TRUE THEN 'payload-missing'
        WHEN payload_matches IS NOT TRUE THEN 'payload-digest-mismatch'
        WHEN (fenced AND prev_digest = before_digest AND entry_matches) IS NOT TRUE THEN 'entry-digest-mismatch'
      END AS fault
      FROM linked
    )
    SELECT max(seq) AS through,
      (array_agg(entry_digest ORDER BY seq DESC))[1] AS digest,
      (array_agg(fault ORDER BY seq) FILTER (WHERE fault IS NOT NULL))[1] AS fault,
      (array_agg(before_seq + 1 ORDER BY seq) FILTER (WHERE fault IS NOT NULL))[1] AS fault_seq
    FROM checked
  `;
}

/** Verifies every entry and payload from the first one to the caller's
 * checkpoint, and that the chain reaches exactly that checkpoint. */
export async function verifyRetainedChain(
  query: Bun.TransactionSQL,
  deadline: AbortSignal,
  request: ReadRecoveryTail,
  nextPage: () => void,
): Promise<RecoveryResult<undefined>> {
  const { localHead } = request;
  let previous = EMPTY_RECOVERY_CHECKPOINT;
  while (previous.seq < localHead.seq) {
    nextPage();
    const [page] = await verifyPage(query, request, previous);
    if (deadline.aborted || !page) return failure("unavailable");
    if (page.fault !== null)
      return failure(
        faults.find((fault) => fault === page.fault) ?? "unavailable",
        Number(page.fault_seq),
      );
    const through = Number(page.through ?? 0);
    if (page.digest === null || through <= previous.seq)
      return failure("history-gap", previous.seq + 1);
    previous = { seq: through, digest: page.digest };
  }
  return previous.digest === localHead.digest
    ? success(undefined)
    : failure("checkpoint-mismatch", localHead.seq);
}
