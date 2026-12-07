/**
 * The dispatcher's state database as a collection kind: the steward digests
 * a newer run replaced and the pickup reads past their reuse window, each a
 * resource of its own, with the file compacted after each removal. The
 * retention rules are the dispatcher's (`dispatch/lib/state-retention.ts`);
 * this kind only runs them on gc's schedule and under its receipts.
 */
import { existsSync } from "node:fs";
import { stateRoot } from "../../dispatch/receipts.ts";
import { statePath } from "../../dispatch/lib/state.ts";
import {
  compactStateDb,
  expiredPickupReads,
  PICKUP_READ_REUSE_DAYS,
  removeExpiredPickupReads,
  trimmableDigests,
  trimSupersededDigests,
} from "../../dispatch/lib/state-retention.ts";
import { exclusiveGcLock } from "../../shared/gc-lock.ts";
import { attempt, ok } from "../../shared/outcome.ts";
import { currentMs } from "../../shared/time.ts";
import type { CollectionKind, Proof, Resource } from "../types.ts";

const DIGESTS = "steward-digests";
const READS = "pickup-reads";

const DESCRIPTIONS: Record<string, string> = {
  [DIGESTS]: "steward digests a newer run replaced",
  [READS]: `pickup reads unused for ${PICKUP_READ_REUSE_DAYS} days`,
};

/** What is left to remove of `id` now, as resource details. */
function pending(id: string, root: string): { count: number; bytes: number } {
  if (id === DIGESTS) {
    const digests = trimmableDigests(currentMs(), root);
    return { count: digests.runs, bytes: digests.bytes };
  }
  const reads = expiredPickupReads(currentMs(), root);
  return { count: reads.rows, bytes: reads.bytes };
}

export function dispatchStateKind(root = stateRoot()): CollectionKind {
  return {
    name: "dispatch-state",
    declaration: "machine (dispatch state retention)",
    inventory: async () => {
      if (!existsSync(statePath(root))) return ok([]);
      return attempt(
        "unavailable",
        "the dispatch state database could not be read",
        () =>
          [DIGESTS, READS].flatMap((id): Resource[] => {
            const left = pending(id, root);
            return left.count === 0
              ? []
              : [{ id, bytes: left.bytes, details: { count: left.count } }];
          }),
      );
    },
    prove: async (resource): Promise<Proof> => {
      const left = attempt(
        "unavailable",
        "the dispatch state database could not be read",
        () => pending(resource.id, root),
      );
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
          const count =
            resource.id === DIGESTS
              ? trimSupersededDigests(currentMs(), root).runs
              : removeExpiredPickupReads(currentMs(), root);
          return { count, file: compactStateDb(root) };
        },
      );
      if (!removed.ok)
        return { outcome: "failed", reason: removed.failure.reason };
      const { count, file } = removed.value;
      return {
        outcome: "collected",
        reason:
          resource.id === DIGESTS
            ? `cut ${count} digests to what later reads check`
            : `removed ${count} pickup reads`,
        details: {
          removed: count,
          fileBefore: file.before,
          fileAfter: file.after,
        },
      };
    },
    describe: (resource) => DESCRIPTIONS[resource.id] ?? resource.id,
    exclusive: (body) => exclusiveGcLock("dispatch-state", body),
  };
}
