// Scope: whether a recovery log holds what its damaged copy still tells.
import type { Database } from "bun:sqlite";
import {
  authorityAdvancesArePrefix,
  fenceIsPrefix,
  purgesArePrefix,
  readPurgeMap,
} from "./sqlite-copy.ts";
import { readHeadsMap, readSingleCoordinator } from "./sqlite-whole.ts";

/** Whether the log went through every checkpoint, fence and purge that the copy
 * names. Each entry's digest covers all entries before it, so the entry at a
 * checkpoint of the copy stands for them. The number of changes says nothing of
 * that: two files that went different ways can count the same. */
export function holdsHistoryOf(
  copy: Database,
  copyPath: string,
  log: Database,
  path: string,
): boolean {
  const { fence } = readSingleCoordinator(copy, copyPath);
  const { fence: logFence } = readSingleCoordinator(log, path);
  const heads = readHeadsMap(copy, fence.instanceId);
  const purges = readPurgeMap(copy, fence.instanceId);
  const logPurges = readPurgeMap(log, fence.instanceId);
  if (!heads || !purges || !logPurges) return false;
  const entry = log.query<{ entry_digest: string }, [string, string, number]>(
    "SELECT entry_digest FROM recovery_entry WHERE instance_id=? AND p=? AND seq=?",
  );
  for (const [partition, { seq, digest }] of heads)
    if (
      seq > 0 &&
      entry.get(fence.instanceId, partition, seq)?.entry_digest !== digest
    )
      return false;
  return (
    fenceIsPrefix(fence, logFence, false) &&
    purgesArePrefix(purges, logPurges, false) &&
    authorityAdvancesArePrefix(copy, log, fence.instanceId, false)
  );
}
