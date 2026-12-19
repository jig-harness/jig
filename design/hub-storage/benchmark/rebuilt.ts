// After a rebuild from the stored observations, every viewer's Work and
// Merge lists must equal the oracle's lists at the final position.
import { isDeepStrictEqual } from "node:util";
import { BenchmarkError } from "./errors.ts";
import { restrictLinks, scopeRepos } from "./emit.ts";
import type { PageRow, View } from "./layouts.ts";
import { expectedRows, type JournalEvent } from "./oracle.ts";
import { publish } from "./snapshot.ts";
import type { Store } from "./store.ts";
import { profile } from "./workload.ts";

function allRows(store: Store, watermark: number): PageRow[] {
  const rows: PageRow[] = [];
  for (;;) {
    const last = rows.at(-1);
    const page = store.layout.page(
      store.raw,
      watermark,
      last && [last.sortTuple, last.id],
    );
    rows.push(...page);
    if (page.length === 0 || page.length < 50) return rows;
  }
}

export function checkRebuilt(
  store: Store,
  events: JournalEvent[],
  head: number,
) {
  for (let viewer = 0; viewer < profile.viewers; viewer++)
    for (const view of ["work", "merge"] as View[]) {
      const published = publish(store, viewer, view, 4_999);
      if (!published)
        throw new BenchmarkError(
          "rebuild-unseeded",
          `rebuild: viewer ${viewer} has no grant`,
        );
      const repos = scopeRepos(store.raw, published.snapshot.grant);
      const got = allRows(store, published.snapshot.watermark).map((r) => ({
        id: r.id,
        body: restrictLinks(r.body, repos),
      }));
      const want = expectedRows(events, viewer, view, head);
      if (!isDeepStrictEqual(got, want))
        throw new BenchmarkError(
          "rebuild-mismatch",
          `rebuild differs from the oracle for viewer ${viewer} ${view}: ${got.length} rows, expected ${want.length}`,
        );
    }
}
