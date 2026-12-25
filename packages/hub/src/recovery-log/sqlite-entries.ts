import type { Database } from "bun:sqlite";
import { type EntryRow, verifyEntry } from "./integrity.ts";
import {
  type CheckedPayloads,
  EMPTY_RECOVERY_CHECKPOINT,
  type RecoveryCheckpoint,
  type RecoveryFence,
} from "./port.ts";

const pageEntries = 256;

/** Every entry with its payload, a page at a time. */
export function* storedEntries(
  db: Database,
  instanceId: string,
  partition: string,
  after = Number.MIN_SAFE_INTEGER,
): Iterable<EntryRow> {
  const page = db.query<EntryRow, [string, string, number]>(
    `SELECT entry.*,payload.bytes FROM recovery_entry AS entry
      LEFT JOIN recovery_payload AS payload
        ON payload.instance_id=entry.instance_id AND payload.digest=entry.payload_digest
      WHERE entry.instance_id=? AND entry.p=? AND entry.seq>?
      ORDER BY entry.seq LIMIT ${pageEntries}`,
  );
  let cursor = after;
  for (;;) {
    const rows = page.all(instanceId, partition, cursor);
    const last = rows.at(-1);
    if (!last) return;
    yield* rows;
    cursor = Number(last.seq);
  }
}

/** Every entry of a partition up to `through` without the payloads that
 * `checked` covers, and with every other payload. The index alone says where a
 * payload is, so a covered one is not read a second time. */
export function* checkedEntries(
  db: Database,
  instanceId: string,
  partition: string,
  through: number,
  checked: CheckedPayloads,
): Iterable<EntryRow> {
  const page = db.query<
    Omit<EntryRow, "bytes"> & { place: number | null },
    [string, string, number]
  >(
    `SELECT entry.*,payload.rowid AS place FROM recovery_entry AS entry
      LEFT JOIN recovery_payload AS payload
        ON payload.instance_id=entry.instance_id AND payload.digest=entry.payload_digest
      WHERE entry.instance_id=? AND entry.p=? AND entry.seq>?
      ORDER BY entry.seq LIMIT ${pageEntries}`,
  );
  const payload = db.query<{ bytes: Uint8Array }, [number]>(
    "SELECT bytes FROM recovery_payload WHERE rowid=?",
  );
  let cursor = Number.MIN_SAFE_INTEGER;
  for (;;) {
    const rows = page.all(instanceId, partition, cursor);
    const last = rows.at(-1);
    if (!last) return;
    for (const { place, ...row } of rows)
      yield Number(row.seq) <= through && checked.has(place, row.payload_digest)
        ? { ...row, bytes: null, checked: true }
        : {
            ...row,
            bytes: place === null ? null : (payload.get(place)?.bytes ?? null),
          };
    cursor = Number(last.seq);
  }
}

/** The copy vouches for each partition through its checkpoint. Verify every
 * newer entry and its payload against that checkpoint before changing the copy. */
export function validCopySuffix(
  db: Database,
  fence: RecoveryFence,
  copyHeads: ReadonlyMap<string, RecoveryCheckpoint>,
  sourceHeads: ReadonlyMap<string, RecoveryCheckpoint>,
): boolean {
  let expectedCount = 0;
  for (const [partition, head] of sourceHeads) {
    const localHead = copyHeads.get(partition) ?? EMPTY_RECOVERY_CHECKPOINT;
    const request = { ...fence, partition, localHead };
    let previous = localHead;
    for (const row of storedEntries(
      db,
      fence.instanceId,
      partition,
      localHead.seq,
    )) {
      const entry = verifyEntry(request, previous, head, row);
      if (!entry.ok) return false;
      previous = { seq: entry.value.seq, digest: entry.value.digest };
    }
    if (previous.seq !== head.seq || previous.digest !== head.digest)
      return false;
    expectedCount += head.seq;
  }
  const total = db
    .query<{ count: number }, []>(
      "SELECT COUNT(*) AS count FROM recovery_entry",
    )
    .get();
  return total?.count === expectedCount;
}
