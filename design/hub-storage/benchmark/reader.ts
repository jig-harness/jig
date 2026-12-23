// A reader process serves two viewers once per second: finish the previous
// snapshot's second page, publish a new snapshot and read its first page, then
// read the feed since the cursor. Every emission rechecks the grant.
import { recheck, restrictLinks, scopeRepos } from "./emit.ts";
import { grantViewer } from "./grants.ts";
import {
  corrupt,
  type Fault,
  type Grant,
  type PageRow,
  type Snapshot,
  type View,
} from "./layouts.ts";
import type { JournalEvent, PageEvent } from "./oracle.ts";
import { checkReply } from "./reply.ts";
import { currentGrant, publish, snapshotTime } from "./snapshot.ts";
import type { Store } from "./store.ts";
import {
  clock,
  narrowScope,
  pageSize,
  until,
  viewerScope,
} from "./workload.ts";

const viewOf = (viewer: number, tick: number): View =>
  (viewer + tick) % 2 === 0 ? "work" : "merge";

export interface ReaderConfig {
  readonly viewers: number[];
  readonly start: number;
  readonly seconds: number;
  readonly inject: Fault | undefined;
}
interface ReaderResult {
  readonly page1: number[];
  readonly page1Wait: number[];
  readonly page2: number[];
  readonly emitted: number;
  readonly suppressed: number;
  readonly feeds: number;
}

interface Pending {
  readonly snapshot: Snapshot;
  readonly position: number;
  readonly total: number;
  readonly last: PageRow;
}
interface ViewerState {
  pending: Pending | undefined;
  cursor: number | undefined;
}

function emitted(store: Store, grant: Grant, rows: PageRow[]) {
  if (store.layout.name === "copy")
    return rows.map((row) => ({ id: row.id, body: row.body as unknown }));
  const repos = scopeRepos(store.raw, grant);
  return rows.map((row) => ({
    id: row.id,
    body: restrictLinks(row.body, repos) as unknown,
  }));
}

function pageEvent(
  base: Omit<PageEvent, "k" | "rows" | "emitted">,
  rows: { id: string; body: unknown }[],
  ok: boolean,
  reason: string,
): PageEvent {
  const parsed = rows.map((r) => ({
    id: r.id,
    body: typeof r.body === "string" ? JSON.parse(r.body) : r.body,
  }));
  return {
    k: "page",
    ...base,
    rows: ok ? parsed : [],
    emitted: ok,
    ...(reason ? { reason } : {}),
  };
}

class Reader {
  readonly page1: number[] = [];
  readonly page1Wait: number[] = [];
  readonly page2: number[] = [];
  readonly journal: JournalEvent[] = [];
  emittedPages = 0;
  suppressed = 0;
  feeds = 0;
  private readonly states = new Map<number, ViewerState>();
  private readonly store: Store;
  private readonly config: ReaderConfig;

  constructor(store: Store, config: ReaderConfig) {
    this.store = store;
    this.config = config;
  }

  private state(viewer: number): ViewerState {
    const hit = this.states.get(viewer) ?? {
      pending: undefined,
      cursor: undefined,
    };
    this.states.set(viewer, hit);
    return hit;
  }

  private finish(
    base: Omit<PageEvent, "k" | "rows" | "emitted">,
    out: { id: string; body: unknown }[],
    check: ReturnType<typeof recheck>,
  ) {
    this.journal.push(pageEvent(base, out, check.allowed, check.reason));
    if (check.allowed) this.emittedPages++;
    else this.suppressed++;
  }

  continuation(viewer: number, tick: number) {
    const st = this.state(viewer);
    const p = st.pending;
    if (!p) return;
    st.pending = undefined;
    const t0 = clock();
    const rows = this.store.layout.page(this.store.raw, p.snapshot.watermark, [
      p.last.sortTuple,
      p.last.id,
    ]);
    if (viewer === 0 && tick === 1) {
      // The continuation was read; narrow this viewer before it is emitted.
      this.journal.push(
        grantViewer(this.store, 0, 2, narrowScope(viewerScope(0))),
      );
    }
    const from = Date.now();
    const check = recheck(
      this.store.raw,
      p.snapshot.grant,
      p.snapshot.watermark,
    );
    const to = Date.now();
    const out = check.allowed
      ? emitted(this.store, p.snapshot.grant, rows)
      : [];
    const elapsed = clock() - t0;
    const base = {
      viewer,
      view: p.snapshot.view,
      part: 2 as const,
      snapshot: p.snapshot.watermark,
      position: p.position,
      grantRev: p.snapshot.grant.grantRev,
      window: { from, to },
      total: p.total,
    };
    this.finish(base, out, check);
    if (check.allowed) {
      this.page2.push(elapsed);
      checkReply({
        view: p.snapshot.view,
        grant: p.snapshot.grant,
        position: p.position,
        total: p.total,
        watermark: p.snapshot.watermark,
        rows: out,
        last: rows.at(-1),
        sequence: 1,
      });
    }
  }

  firstPage(viewer: number, tick: number) {
    const st = this.state(viewer);
    const view = viewOf(viewer, tick);
    const t0 = clock();
    const published = publish(this.store, viewer, view, tick, () =>
      snapshotTime(this.config.start + tick * 1000),
    );
    if (!published) return;
    const waited = this.store.beginMs;
    const { snapshot, position } = published;
    st.cursor ??= position;
    if (viewer === 0 && tick === 1 && this.config.inject)
      this.store.transaction(false, (r) =>
        corrupt(this.store.layout, r, this.config.inject as Fault, snapshot),
      );
    const r = this.store.raw;
    const rows = this.store.layout.page(r, snapshot.watermark);
    const total = Number(
      r.all(
        "SELECT count(*) AS n FROM query_row WHERE p='work' AND watermark=?",
        [snapshot.watermark],
      )[0]?.n,
    );
    const from = Date.now();
    const check = recheck(r, snapshot.grant, snapshot.watermark);
    const to = Date.now();
    const out = check.allowed ? emitted(this.store, snapshot.grant, rows) : [];
    const elapsed = clock() - t0;
    const base = {
      viewer,
      view,
      part: 1 as const,
      snapshot: snapshot.watermark,
      position,
      grantRev: snapshot.grant.grantRev,
      window: { from, to },
      total,
    };
    this.finish(base, out, check);
    const last = rows.at(-1);
    if (!check.allowed || !last) return;
    this.page1.push(elapsed);
    this.page1Wait.push(waited);
    checkReply({
      view,
      grant: snapshot.grant,
      position,
      total,
      watermark: snapshot.watermark,
      rows: out,
      last,
      sequence: 0,
    });
    if (total > pageSize) st.pending = { snapshot, position, total, last };
  }

  feed(viewer: number) {
    const st = this.state(viewer);
    const found = currentGrant(this.store, `u${viewer}`);
    if (!found || st.cursor === undefined) return;
    const { grant, head } = found;
    const from = Date.now();
    const rows = this.store.layout.feed(this.store.raw, grant, st.cursor, head);
    const check = recheck(this.store.raw, grant, undefined);
    const to = Date.now();
    if (!check.allowed) return;
    const repos = scopeRepos(this.store.raw, grant);
    const deltas = rows.map((row) => ({
      seq: row.seq,
      id: row.id,
      body: restrictLinks(row.body, repos) as unknown,
    }));
    this.journal.push({
      k: "feed",
      viewer,
      from: st.cursor,
      to: head,
      grantRev: grant.grantRev,
      window: { from, to },
      deltas,
    });
    st.cursor = head;
    this.feeds++;
  }
}

export async function runReader(store: Store, config: ReaderConfig) {
  const reader = new Reader(store, config);
  for (let tick = 0; tick < config.seconds; tick++) {
    await until(config.start + tick * 1000);
    for (const viewer of config.viewers) {
      reader.continuation(viewer, tick);
      reader.firstPage(viewer, tick);
      reader.feed(viewer);
    }
  }
  const result: ReaderResult = {
    page1: reader.page1,
    page1Wait: reader.page1Wait,
    page2: reader.page2,
    emitted: reader.emittedPages,
    suppressed: reader.suppressed,
    feeds: reader.feeds,
  };
  return { result, journal: reader.journal };
}
