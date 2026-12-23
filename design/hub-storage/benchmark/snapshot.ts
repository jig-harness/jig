// Publishing a snapshot in one transaction and reading a viewer's grant.
import type { Grant, Snapshot, View } from "./layouts.ts";
import type { Store } from "./store.ts";

const snapshotLifeMs = 2500;

/** The two-tick test ages snapshots by the schedule. Journal windows and
 * latency measurements still use the real clocks. */
export function snapshotTime(scheduledAt: number): number {
  return process.env.JIG_BENCHMARK_TEST_CLOCK === "1"
    ? scheduledAt
    : Date.now();
}

export function currentGrant(
  store: Store,
  subject: string,
): { grant: Grant; head: number } | undefined {
  const row = store.raw.all(
    "SELECT h.applied_seq AS head,a.grant_rev,a.scope_digest,a.enabled FROM partition_head h,access_revision a WHERE h.p='work' AND a.p='work' AND a.subject=?",
    [subject],
  )[0];
  if (!row || Number(row.enabled) !== 1) return undefined;
  return {
    grant: {
      subject,
      grantRev: Number(row.grant_rev),
      scopeDigest: String(row.scope_digest),
    },
    head: Number(row.head),
  };
}

/** Publish a snapshot in one transaction; the position is the work head it read. */
export function publish(
  store: Store,
  viewer: number,
  view: View,
  tick: number,
  now: () => number = Date.now,
): { snapshot: Snapshot; position: number } | undefined {
  return store.transaction(true, (r) => {
    const found = currentGrant(store, `u${viewer}`);
    if (!found) return undefined;
    const position = found.head;
    const watermark =
      position * 1_000_000 +
      viewer * 10_000 +
      (view === "merge" ? 5_000 : 0) +
      (tick % 5_000);
    const snapshot: Snapshot = { watermark, view, grant: found.grant };
    r.run(
      `INSERT INTO query_snapshot(p,principal,grant_rev,scope_digest,audience,operation,query_digest,watermark,stream_heads,valid_until)
       VALUES ('work',?,?,?,'viewer',?,?,?,?,?)`,
      [
        found.grant.subject,
        found.grant.grantRev,
        found.grant.scopeDigest,
        view === "work" ? "work.list" : "viewer.snapshot",
        view,
        watermark,
        String(position),
        now() + snapshotLifeMs,
      ],
    );
    store.layout.publish(r, snapshot);
    return { snapshot, position };
  });
}
