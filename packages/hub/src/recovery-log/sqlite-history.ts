// Scope: whether one of a recovery log and its copy holds what the other one,
// which may be damaged, still tells of.
import type { Database } from "bun:sqlite";
import { entryDigest, type EntryRow } from "./integrity.ts";
import { fenceIsPrefix, runRowFits, type RunTableRow } from "./sqlite-copy.ts";
import { faultOf } from "./sqlite-place.ts";
import { readSingleCoordinator } from "./sqlite-whole.ts";

/** Whether `holds` accepts each row of a query. */
function every<Row>(
  db: Database,
  query: string,
  holds: (row: Row) => boolean,
): boolean {
  using rows = db.prepare<Row, []>(query);
  for (const row of rows.iterate()) if (!holds(row)) return false;
  return true;
}

/** Whether an entry is as the Hub wrote it. Damage makes no such row. */
const fitsItsDigest = (row: EntryRow & { instance_id: string; p: string }) =>
  entryDigest({
    instanceId: row.instance_id,
    partition: row.p,
    coordinatorFenceToken: Number(row.coordinator_fence_token),
    seq: Number(row.seq),
    expectedPrevSeq: Number(row.prev_seq),
    expectedPrevDigest: row.prev_digest,
    version: row.version as 1,
    opId: row.op_id,
    retryKey: row.retry_key,
    payloadDigest: row.payload_digest,
    decidedTransition: row.decided_transition,
  }) === row.entry_digest;

/** Whether `other` has every partition, authority advance and piece of evidence
 * of `one`, and went through every checkpoint, fence, purge and run that `one`
 * names. Each entry's digest covers all entries before it, so the entry at a
 * checkpoint stands for them. Evidence may be purged in `other`, and its bytes in
 * `one` may be what is damaged. So may the instance of a row, which is why a row
 * counts under any. The number of changes says nothing of all that: two files
 * that went different ways can count the same. What cannot be read of `one` tells
 * of nothing, and hides nothing else that it still tells of. */
export function holdsHistoryOf(
  one: Database,
  onePath: string,
  other: Database,
  otherPath: string,
): boolean {
  const { fence } = readSingleCoordinator(other, otherPath);
  const { instanceId } = fence;
  const partition = other.query<unknown, [string, string]>(
    "SELECT 1 FROM anchor_head WHERE instance_id=? AND p=?",
  );
  const entry = other.query<unknown, [string, string, number, string]>(
    "SELECT 1 FROM recovery_entry WHERE instance_id=? AND p=? AND seq=? AND entry_digest=?",
  );
  const purge = other.query<{ through_rev: number }, [string, string]>(
    "SELECT through_rev FROM purge_marker WHERE instance_id=? AND object_id=?",
  );
  // SQLite can hold text for a number, which is neither smaller nor larger.
  const isPurged = (object: string, revision: number) =>
    Number(purge.get(instanceId, object)?.through_rev) >= Number(revision);
  const advance = other.query<unknown, [string, number, number, number]>(
    "SELECT 1 FROM authority_advance WHERE instance_id=? AND authority_generation=? AND coordinator_fence_token=? AND recovery_epoch=?",
  );
  const run = other
    .query<RunTableRow, [string]>(
      "SELECT * FROM recovery_run WHERE instance_id=?",
    )
    .get(instanceId);
  const evidence = other.query<unknown, [string, string, number, string]>(
    "SELECT 1 FROM recovery_evidence WHERE instance_id=? AND object_id=? AND revision=? AND digest=?",
  );
  const answers = [
    () =>
      fenceIsPrefix(readSingleCoordinator(one, onePath).fence, fence, false),
    () =>
      every<{ p: string; seq: number; digest: string }>(
        one,
        "SELECT p,seq,digest FROM anchor_head",
        ({ p, seq, digest }) =>
          Boolean(
            partition.get(instanceId, p) &&
              (seq === 0 || entry.get(instanceId, p, seq, digest)),
          ),
      ),
    // A head that was lost or set back hides no entry that is still there.
    () =>
      every<EntryRow & { instance_id: string; p: string }>(
        one,
        "SELECT * FROM recovery_entry",
        (row) =>
          Boolean(
            entry.get(instanceId, row.p, Number(row.seq), row.entry_digest),
          ) || !fitsItsDigest(row),
      ),
    () =>
      every<{ object_id: string; through_rev: number }>(
        one,
        "SELECT object_id,through_rev FROM purge_marker",
        (row) => isPurged(row.object_id, row.through_rev),
      ),
    () =>
      every<{ generation: number; token: number; epoch: number }>(
        one,
        "SELECT authority_generation AS generation,coordinator_fence_token AS token,recovery_epoch AS epoch FROM authority_advance",
        ({ generation, token, epoch }) =>
          Boolean(advance.get(instanceId, generation, token, epoch)),
      ),
    () =>
      every<RunTableRow>(one, "SELECT * FROM recovery_run", (row) =>
        Boolean(run && runRowFits(row, run, false)),
      ),
    () =>
      every<{ object_id: string; revision: number; digest: string }>(
        one,
        "SELECT object_id,revision,digest FROM recovery_evidence",
        (row) =>
          Boolean(
            evidence.get(instanceId, row.object_id, row.revision, row.digest),
          ) || isPurged(row.object_id, row.revision),
      ),
  ];
  return answers.every((holds) => {
    try {
      return holds();
    } catch (error) {
      if (faultOf(error, onePath).code === "log-invalid") return true;
      throw error;
    }
  });
}
