// Scope: whether a recovery log holds what its damaged copy still tells.
import type { Database } from "bun:sqlite";
import {
  authorityAdvancesArePrefix,
  fenceIsPrefix,
  purgesArePrefix,
  readPurgeMap,
  runIsPrefix,
} from "./sqlite-copy.ts";
import { readHeadsMap, readSingleCoordinator } from "./sqlite-whole.ts";

/** Whether the log has, or has purged, each piece of evidence that the copy names.
 * The bytes in the copy may be what is damaged. */
function holdsEvidenceOf(
  copy: Database,
  log: Database,
  instanceId: string,
  purges: NonNullable<ReturnType<typeof readPurgeMap>>,
): boolean {
  using rows = copy.prepare<
    { object_id: string; revision: number; digest: string },
    []
  >("SELECT object_id,revision,digest FROM recovery_evidence");
  const kept = log.query<{ digest: string }, [string, string, number]>(
    "SELECT digest FROM recovery_evidence WHERE instance_id=? AND object_id=? AND revision=?",
  );
  for (const { object_id: object, revision, digest } of rows.iterate()) {
    if (kept.get(instanceId, object, revision)?.digest === digest) continue;
    // SQLite can hold text for a number, which is neither smaller nor larger.
    const isPurged =
      Number(purges.get(object)?.through_rev) >= Number(revision);
    if (!isPurged) return false;
  }
  return true;
}

/** Whether the log has every partition and piece of evidence of the copy, and
 * went through every checkpoint, fence, purge and run that the copy names. Each
 * entry's digest covers all entries before it, so the entry at a checkpoint of
 * the copy stands for them. The number of changes says nothing of that: two
 * files that went different ways can count the same. */
export function holdsHistoryOf(
  copy: Database,
  copyPath: string,
  log: Database,
  path: string,
): boolean {
  const { fence } = readSingleCoordinator(copy, copyPath);
  const { fence: logFence } = readSingleCoordinator(log, path);
  const heads = readHeadsMap(copy, fence.instanceId);
  const logHeads = readHeadsMap(log, fence.instanceId);
  const purges = readPurgeMap(copy, fence.instanceId);
  const logPurges = readPurgeMap(log, fence.instanceId);
  if (!heads || !logHeads || !purges || !logPurges) return false;
  const entry = log.query<{ entry_digest: string }, [string, string, number]>(
    "SELECT entry_digest FROM recovery_entry WHERE instance_id=? AND p=? AND seq=?",
  );
  for (const [partition, { seq, digest }] of heads) {
    if (!logHeads.has(partition)) return false;
    if (seq === 0) continue;
    const found = entry.get(fence.instanceId, partition, seq);
    if (found?.entry_digest !== digest) return false;
  }
  return (
    fenceIsPrefix(fence, logFence, false) &&
    purgesArePrefix(purges, logPurges, false) &&
    authorityAdvancesArePrefix(copy, log, fence.instanceId, false) &&
    runIsPrefix(copy, log, fence.instanceId, false) &&
    holdsEvidenceOf(copy, log, fence.instanceId, logPurges)
  );
}
