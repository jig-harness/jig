/**
 * The dispatcher's state database as a collection kind: the steward digests
 * a newer run replaced and the pickup reads past their reuse window, each a
 * resource of its own, with the file compacted after each removal. The
 * retention rules are the dispatcher's (`dispatch/lib/state-retention.ts`);
 * this kind only runs them on gc's schedule and under its receipts.
 */
import { existsSync } from "node:fs";
import { reclaimPending } from "../../shared/records/reclaim.ts";
import { stateRoot } from "../../shared/machine-file/state-root.ts";
import {
  readOnlyStateDb,
  stateDb,
  statePath,
} from "../../dispatch/lib/state.ts";
import {
  compactStateDb,
  expiredPickupReads,
  PICKUP_READ_REUSE_DAYS,
  removeExpiredPickupReads,
  trimmableDigests,
  trimSupersededDigests,
  uninitializedPickupReads,
} from "../../dispatch/lib/state-retention.ts";
import { exclusiveGcLock } from "../../shared/gc-lock.ts";
import { attempt, failed, ok, type Outcome } from "../../shared/outcome.ts";
import { currentMs } from "../../shared/time.ts";
import type { CollectionKind, Proof, Resource } from "../types.ts";

const DIGESTS = "steward-digests";
const READS = "pickup-reads";
const INITIALIZE_READS = "pickup-read-initialization";
const RECLAIM = "state-db-reclaim";

const DESCRIPTIONS: Record<string, string> = {
  [DIGESTS]: "steward digests a newer run replaced",
  [READS]: `pickup reads unused for ${PICKUP_READ_REUSE_DAYS} days`,
  [INITIALIZE_READS]: "pickup reads from before retention tracking",
  [RECLAIM]: "free pages remaining in the dispatch state database",
};

/**
 * What is left to remove of `id` now, read without migrating or writing
 * the database: a report run never chooses when it changes.
 */
function pending(
  id: string,
  root: string,
): Outcome<{ count: number; bytes: number }, "unavailable"> {
  const opened = readOnlyStateDb(root);
  if (!opened.ok) return failed("unavailable", opened.failure.reason);
  if (opened.value === null) return ok({ count: 0, bytes: 0 });
  const { db, behind } = opened.value;
  try {
    // A schema before this release has no retention columns yet: nothing
    // is past retention until a tick brings it forward, and a database a
    // retired dispatcher left behind never fails gc.
    if (behind) return ok({ count: 0, bytes: 0 });
    return attempt(
      "unavailable",
      "the dispatch state database could not be read",
      () => {
        if (id === DIGESTS) {
          const digests = trimmableDigests(db, currentMs());
          return { count: digests.runs, bytes: digests.bytes };
        }
        if (id === INITIALIZE_READS)
          return { count: uninitializedPickupReads(db), bytes: 0 };
        if (id === RECLAIM)
          return { count: reclaimPending(db) ? 1 : 0, bytes: 0 };
        const reads = expiredPickupReads(db, currentMs());
        return { count: reads.rows, bytes: reads.bytes };
      },
    );
  } finally {
    db.close();
  }
}

export function dispatchStateKind(root = stateRoot()): CollectionKind {
  return {
    name: "dispatch-state",
    declaration: "machine (dispatch state retention)",
    inventory: async () => {
      if (!existsSync(statePath(root))) return ok([]);
      const resources: Resource[] = [];
      for (const id of [DIGESTS, READS, INITIALIZE_READS, RECLAIM]) {
        const left = pending(id, root);
        if (!left.ok) return left;
        if (left.value.count > 0)
          resources.push({
            id,
            bytes: left.value.bytes,
            details: { count: left.value.count },
          });
      }
      return ok(resources);
    },
    prove: async (resource): Promise<Proof> => {
      const left = pending(resource.id, root);
      if (!left.ok) return { state: "unverified", reason: left.failure.reason };
      if (left.value.count === 0)
        return { state: "live", reason: "nothing past its retention remains" };
      return {
        state: "dead",
        reason:
          resource.id === DIGESTS
            ? "a newer steward run of the same repository replaced these, and none still runs"
            : `no tick read or wrote these for ${PICKUP_READ_REUSE_DAYS} days`,
        details: { count: left.value.count },
      };
    },
    collect: async (resource) => {
      const removed = attempt(
        "unavailable",
        "the dispatch state database could not be written",
        () => {
          const initialized =
            resource.id === INITIALIZE_READS
              ? uninitializedPickupReads(stateDb(root))
              : 0;
          const cut =
            resource.id === DIGESTS
              ? trimSupersededDigests(currentMs(), root)
              : null;
          const count =
            cut?.runs ?? removeExpiredPickupReads(currentMs(), root);
          return {
            count:
              resource.id === INITIALIZE_READS
                ? initialized
                : resource.id === RECLAIM
                  ? 1
                  : count,
            unreadable: cut?.unreadable ?? 0,
            file: compactStateDb(root),
          };
        },
      );
      if (!removed.ok)
        return { outcome: "failed", reason: removed.failure.reason };
      const { count, unreadable, file } = removed.value;
      const reason =
        resource.id === DIGESTS
          ? `cut ${count} digests to what later reads take${unreadable > 0 ? `, ${unreadable} of them unreadable and removed whole` : ""}`
          : resource.id === INITIALIZE_READS
            ? `initialized ${count} pickup reads for retention`
            : resource.id === RECLAIM
              ? "retried reclaiming free database pages"
              : `removed ${count} pickup reads`;
      return {
        outcome: "collected",
        reason: file.checkpointBusy
          ? `${reason}; a reader held the database, so its log is folded in by a later run`
          : reason,
        details: {
          removed: count,
          unreadable,
          fileBefore: file.before,
          fileAfter: file.after,
          checkpointBusy: file.checkpointBusy,
          reclaimPending: file.reclaimPending,
        },
      };
    },
    describe: (resource) => DESCRIPTIONS[resource.id] ?? resource.id,
    exclusive: (body) => exclusiveGcLock("dispatch-state", body),
  };
}
