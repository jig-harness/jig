// Scope: the approval decision stored alongside a pull observation. The
// comparison and requirements stay available after the review details expire.
import { sql } from "drizzle-orm/sql";
import { digestBytes } from "../recovery-log/integrity.ts";
import { first, type Queries, storedInteger } from "./connection.ts";
import { canonicalJson } from "./records.ts";
import { eventBody } from "./source-events.ts";

export function reviewDigest(events: unknown) {
  return digestBytes(new TextEncoder().encode(canonicalJson(events)));
}

/** Both receipt formats represent the same comparison and review set. */
export function compactApprovalReceipt(body: string): string {
  const { events, ...receipt } = eventBody(body);
  return events === undefined
    ? body
    : canonicalJson({ ...receipt, reviewDigest: reviewDigest(events) });
}

const BINDINGS_PER_STEP = 32;
const BODIES_PER_STEP = 16;

interface ReceiptKey {
  readonly occurred_ms: bigint;
  readonly entity: string;
  readonly id: bigint;
}

interface ReceiptScan {
  /** Receipts older than this were already checked. */
  through: number;
  cutoff: number;
  next: number;
  binding?: string;
  afterBinding?: string;
  after?: ReceiptKey;
}

const approvalIndex = (partition: string) =>
  sql`FROM event_record INDEXED BY by_binding WHERE p=${partition} AND family='approval'`;

/** Skip to the next binding using the index. A frequently read pull may have
 * thousands of receipts, but the first date needs only one seek. */
function approvalBindings(tx: Queries, partition: string, scan: ReceiptScan) {
  const index = approvalIndex(partition);
  const later =
    scan.afterBinding === undefined
      ? sql.empty()
      : sql`AND binding>${scan.afterBinding}`;
  return first<{
    last: string | null;
    old: string | null;
    next: bigint | null;
  }>(
    tx,
    sql`WITH RECURSIVE bindings(binding,n) AS (
      SELECT (SELECT min(binding) ${index} ${later}),1
      UNION ALL SELECT (SELECT min(binding) ${index} AND binding>bindings.binding),n+1
      FROM bindings WHERE binding IS NOT NULL AND n<${BINDINGS_PER_STEP}
    ), dates AS MATERIALIZED (
      SELECT binding,(SELECT min(occurred_ms) ${index}
        AND binding=bindings.binding AND occurred_ms>=${scan.through}) AS at
      FROM bindings WHERE binding IS NOT NULL
    )
    SELECT max(binding) AS last,min(CASE WHEN at<${scan.cutoff} THEN binding END) AS old,
      min(CASE WHEN at>=${scan.cutoff} THEN at END) AS next FROM dates`,
  );
}

function trimReceiptPage(
  tx: Queries,
  partition: string,
  binding: string,
  scan: ReceiptScan,
) {
  const { after } = scan;
  const later = after
    ? sql`AND (occurred_ms,entity,rowid)>(${after.occurred_ms},${after.entity},${after.id})`
    : sql.empty();
  const index = approvalIndex(partition);
  const page = tx.all<ReceiptKey>(
    sql`SELECT occurred_ms,entity,rowid AS id ${index} AND binding=${binding}
      AND occurred_ms>=${scan.through} AND occurred_ms<${scan.cutoff} ${later}
      ORDER BY occurred_ms,entity,rowid LIMIT ${BODIES_PER_STEP}`,
  );
  const last = page.at(-1);
  if (last) {
    const keys = page.map(({ id }) =>
      storedInteger(id, "approval receipt rowid", 1),
    );
    const receipts = tx.all<{ id: bigint; body: string }>(
      sql`SELECT rowid AS id,body FROM event_record
        WHERE rowid IN (SELECT value FROM json_each(${JSON.stringify(keys)}))
        AND json_type(body,'$.events') IS NOT NULL`,
    );
    for (const { id, body } of receipts)
      tx.run(sql`UPDATE event_record SET body=${compactApprovalReceipt(body)}
        WHERE rowid=${id}`);
    // Re-read the keys if the writer still has to confirm their changes.
    if (receipts.length > 0) return;
    if (page.length === BODIES_PER_STEP) {
      scan.after = last;
      return;
    }
  }

  const future = first<{ at: bigint | null }>(
    tx,
    sql`SELECT min(occurred_ms) AS at ${index}
    AND binding=${binding} AND occurred_ms>=${scan.cutoff}`,
  );
  if (future?.at != null)
    scan.next = Math.min(
      scan.next,
      storedInteger(future.at, "approval receipt time"),
    );
  scan.afterBinding = binding;
  delete scan.binding;
  delete scan.after;
}

/** Source intake now writes digests. Check legacy receipts in covering-index
 * pages, reading bodies only as they reach their retention deadline. */
export function approvalReceiptUpkeep() {
  const scans = new Map<string, ReceiptScan>();
  return (tx: Queries, partition: string, beforeMs: number): boolean => {
    if (!partition.startsWith("repo:")) return false;
    const scan = scans.get(partition) ?? {
      through: 0,
      cutoff: beforeMs,
      next: Infinity,
    };
    scans.set(partition, scan);
    if (scan.through === scan.cutoff) {
      if (beforeMs <= scan.next) return false;
      scan.cutoff = beforeMs;
      scan.next = Infinity;
    }

    if (scan.binding !== undefined) {
      trimReceiptPage(tx, partition, scan.binding, scan);
      return true;
    }

    const found = approvalBindings(tx, partition, scan);
    if (found?.next != null)
      scan.next = Math.min(
        scan.next,
        storedInteger(found.next, "approval receipt time"),
      );
    if (found?.old != null) {
      scan.binding = found.old;
      return true;
    }
    if (found?.last != null) {
      scan.afterBinding = found.last;
      return true;
    }
    delete scan.afterBinding;
    scan.through = scan.cutoff;
    return beforeMs > scan.next;
  };
}
