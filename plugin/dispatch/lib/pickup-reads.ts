/**
 * What a tick's reads keep for the next tick: assignment metadata, which a
 * changed tracker timestamp invalidates, the page size a forge query read
 * at (`tick-reads.ts`), open pull requests' changed files, and parked review
 * threads' comments (`sources/park-threads.ts`).
 *
 * Each entry keeps when it was last read or written (`used_at_ms`), at most
 * an hour stale, so `jig gc` removes the entries no tick reads any more
 * (`state-retention.ts`).
 */
import { swallow } from "../../shared/errors.ts";
import { currentMs } from "../../shared/time.ts";
import { stateDb } from "./state.ts";

/**
 * The keys the delegated merge's journal keeps here (`merge-journal.ts`):
 * its intents, cadences and cursors are durable state, not cached reads, so
 * retention never removes them by age.
 */
export const MERGE_JOURNAL_KEY_PREFIX = "delegated-merge";

/** The tick replaces its recorded login when the active credential changes or the login ages out. */
export const TICK_FORGE_LOGIN_KEY = "tick-forge-login:active";

/** Readings whose lifetime is decided by their owner. */
export const DURABLE_PICKUP_READ_KEY_PREFIXES = [
  MERGE_JOURNAL_KEY_PREFIX,
  "red-base:",
  TICK_FORGE_LOGIN_KEY,
] as const;

/** How stale an entry's last use may read before a read writes it again. */
const USE_STAMP_MS = 3_600_000;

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
      .query("SELECT value, used_at_ms AS used FROM pickup_reads WHERE key = ?")
      .get(key) as { value: string; used: number | null } | null;
    if (row === null) return null;
    const parsed: unknown = JSON.parse(row.value);
    stampUse(key, row.used);
    return parsed as T | null;
  },
  keep(key, value) {
    stateDb()
      .query(
        "INSERT OR REPLACE INTO pickup_reads (key,value,used_at_ms) VALUES (?,?,?)",
      )
      .run(key, JSON.stringify(value), currentMs());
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

/** Record that an entry was read, when its last use reads older than the stamp's step; a failure costs only the stamp. */
function stampUse(key: string, used: number | null): void {
  const now = currentMs();
  if (used !== null && now - used < USE_STAMP_MS) return;
  try {
    stateDb()
      .query("UPDATE pickup_reads SET used_at_ms = ? WHERE key = ?")
      .run(now, key);
  } catch (error) {
    swallow(error, "stamp a pickup read's use");
  }
}
