/**
 * What a tick's reads keep for the next tick: assignment metadata, which a
 * changed tracker timestamp invalidates, the page size a forge query read
 * at (`tick-reads.ts`), open pull requests' changed files, and parked review
 * threads' comments (`sources/park-threads.ts`).
 */
import { swallow } from "../../shared/errors.ts";
import { stateDb } from "./state.ts";

export interface PickupReads {
  get<T>(key: string): T | null;
  set(key: string, value: unknown): void;
}

/**
 * Cache failures cost a fresh read; they never authorize a launch. `read` and
 * `keep` are for state whose caller must hear of a failure: they throw it.
 */
export const pickupReads: PickupReads & {
  read<T>(key: string): T | null;
  keep(key: string, value: unknown): void;
  /** Drop retired keys within an ASCII prefix from a complete population read. */
  prune(prefix: string, liveKeys: readonly string[]): void;
} = {
  read<T>(key: string): T | null {
    const row = stateDb()
      .query("SELECT value FROM pickup_reads WHERE key = ?")
      .get(key) as { value: string } | null;
    const parsed: unknown = row === null ? null : JSON.parse(row.value);
    return parsed as T | null;
  },
  keep(key, value) {
    stateDb()
      .query("INSERT OR REPLACE INTO pickup_reads (key,value) VALUES (?,?)")
      .run(key, JSON.stringify(value));
  },
  get<T>(key: string): T | null {
    try {
      return pickupReads.read<T>(key);
    } catch (error) {
      swallow(error, "read pickup cache");
      return null;
    }
  },
  set(key, value) {
    try {
      pickupReads.keep(key, value);
    } catch (error) {
      swallow(error, "write pickup cache");
    }
  },
  prune(prefix, liveKeys) {
    try {
      stateDb()
        .query(
          `DELETE FROM pickup_reads
           WHERE key >= ? AND key < ?
           AND key NOT IN (SELECT value FROM json_each(?))`,
        )
        .run(prefix, `${prefix}\uffff`, JSON.stringify(liveKeys));
    } catch (error) {
      swallow(error, "prune closed pull requests' readings");
    }
  },
};
