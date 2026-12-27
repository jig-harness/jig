// The first time the Hub sees each repository's author enabled survives a
// restart. Removing an author ends that period of eligibility.
import {
  changed,
  type Queries,
  readQuery,
  safeInteger,
  unchanged,
} from "./connection.ts";
import { appendEvent, latestEvent } from "./source-events.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { canonicalJson } from "./records.ts";

/** How far back a missed delivery can be recovered. */
export const MERGE_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1_000;

type Enabled = Readonly<Record<string, Readonly<Record<string, number>>>>;
const FAMILY = "merge-author-policy";
const enabled = (db: Queries) =>
  (latestEvent(db, "work", FAMILY, FAMILY)?.body.enabled ?? {}) as Enabled;

export const mergeAuthors = (db: Queries, partition: string) =>
  enabled(db)[partition] ?? {};

export function mergeAuthorPolicyOperations(
  mutate: RecoveryMutation,
  read: Queries,
  now: () => number,
) {
  return {
    /** Replace the configured set, including removals and repository changes. */
    configureMergeAuthors(config: ReadonlyMap<string, readonly string[]>) {
      return mutate("work", [], (tx) => {
        const previous = enabled(tx);
        const nowMs = safeInteger(now(), "Hub clock");
        const next: Enabled = Object.fromEntries(
          [...config].map(([partition, authors]) => [
            partition,
            Object.fromEntries(
              authors.map((raw) => {
                const login = raw.toLowerCase();
                const since = previous[partition]?.[login];
                return [login, typeof since === "number" ? since : nowMs];
              }),
            ),
          ]),
        );
        if (canonicalJson(next) === canonicalJson(previous)) return unchanged;
        appendEvent(tx, {
          partition: "work",
          family: FAMILY,
          entity: FAMILY,
          binding: FAMILY,
          occurredAtMs: nowMs,
          body: { enabled: next },
        });
        return changed;
      });
    },
    mergeAuthors: (partition: string) =>
      readQuery(() => mergeAuthors(read, partition)),
  };
}
