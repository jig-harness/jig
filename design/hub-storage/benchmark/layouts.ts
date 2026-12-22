// The two candidate physical layouts for a stable page, behind one interface.
//   copy: a snapshot copies each authorized row body into query_row.
//   pin:  a snapshot stores (sort_tuple, stable_id, version) and points at an
//         immutable version row written when the item changed.
// Both start from the same relational tables and build the same row bodies.
import { isRecord, decodeJson } from "../../../plugin/shared/guards.ts";
import { Defect } from "../../../plugin/shared/outcome.ts";
import { bodyOf, mergeMember, mergeTuple, workTuple } from "./rowsql.ts";

export type Engine = "sqlite" | "postgres";
export type View = "work" | "merge";
export const faults = ["stale", "duplicate", "unauthorized", "newer"] as const;
export type Fault = (typeof faults)[number];
export type Row = Record<string, unknown>;
/** (watermark, sort_tuple, stable_id) of one snapshot row. */
export type RowKey = [number, string, string];

/** Engine-neutral SQL handle: `?` placeholders, integers returned as bigint. */
export interface Raw {
  readonly engine: Engine;
  all<T = Row>(text: string, params?: unknown[]): T[];
  run(text: string, params?: unknown[]): void;
}
export interface Grant {
  readonly subject: string;
  readonly grantRev: number;
  readonly scopeDigest: string;
}
export interface Snapshot {
  readonly watermark: number;
  readonly view: View;
  readonly grant: Grant;
}
export interface PageRow {
  readonly sortTuple: string;
  readonly id: string;
  readonly body: string;
}
export interface FeedRow {
  readonly seq: number;
  readonly id: string;
  readonly body: string;
}

export interface Layout {
  readonly name: "copy" | "pin";
  /** Every table whose size counts toward the read model. */
  readonly tables: readonly string[];
  ddl(): string[];
  writeVersions(r: Raw, seq: number, ids: readonly string[]): void;
  writeDeltas(r: Raw, seq: number, ids: readonly string[]): void;
  publish(r: Raw, snapshot: Snapshot): void;
  page(r: Raw, watermark: number, after?: readonly [string, string]): PageRow[];
  feed(r: Raw, grant: Grant, from: number, to: number): FeedRow[];
  prune(r: Raw, floor: number, nowMs: number): void;
  purge(r: Raw, id: string): void;
  clear(r: Raw): void;
  /** Fault injection into one stored snapshot row, keyed by (watermark, sort_tuple, stable_id). */
  readonly faults: {
    duplicate(r: Raw, key: RowKey): void;
    foreign(r: Raw, snapshot: Snapshot): void;
    revise(r: Raw, key: RowKey, fault: "stale" | "newer"): void;
  };
}

const pageSize = 50;
const sharedTables = [
  "source_item",
  "item_facet",
  "item_edge",
  "query_snapshot",
  "query_row",
  "stream_delta",
];
const scopeOf = `m.p='directory' AND m.subject=? AND m.grant_rev=? AND m.scope_digest=? AND m.facet='repo'`;
const grantParams = (g: Grant) => [g.subject, g.grantRev, g.scopeDigest];
/** A viewer's scope at emission, joined to the item of a delta. */
const authorized = `JOIN scope_member m ON ${scopeOf} AND m.resource=i.repo`;
/** One delta serves every viewer. Scope and links are applied when it is read,
 * so feed cost stays independent of the number of viewers in both layouts. */
const feedAudience = "viewer";

const view = {
  work: { kind: "i.source_kind='issue'", tuple: workTuple },
  merge: { kind: mergeMember, tuple: mergeTuple },
} as const;

const num = (value: unknown) => Number(value);
const asPage = (rows: Row[]): PageRow[] =>
  rows.map((row) => ({
    sortTuple: String(row.sort_tuple),
    id: String(row.stable_id),
    body: String(row.body),
  }));
const keyOf = (r: Raw, watermark: number) =>
  r.all(
    "SELECT sort_tuple,stable_id FROM query_row WHERE p='work' AND watermark=? ORDER BY sort_tuple,stable_id LIMIT 1",
    [watermark],
  )[0];

function pageQuery(
  select: string,
  from: string,
  after?: readonly [string, string],
) {
  const seek = after ? "AND (q.sort_tuple,q.stable_id)>(?,?)" : "";
  return {
    text: `SELECT q.sort_tuple,q.stable_id,${select} AS body FROM query_row q ${from}
      WHERE q.p='work' AND q.watermark=? ${seek} ORDER BY q.sort_tuple,q.stable_id LIMIT ${pageSize}`,
    seek: after ? [after[0], after[1]] : [],
  };
}

function commonPrune(r: Raw, floor: number, nowMs: number) {
  r.run("DELETE FROM query_snapshot WHERE p='work' AND valid_until<?", [nowMs]);
  r.run("DELETE FROM stream_delta WHERE p='work' AND stream_seq<?", [floor]);
}
function commonPurge(r: Raw, id: string) {
  r.run(
    "DELETE FROM query_snapshot WHERE p='work' AND watermark IN (SELECT watermark FROM query_row WHERE stable_id=?)",
    [id],
  );
  r.run("DELETE FROM stream_delta WHERE p='work' AND binding=?", [id]);
  r.run("DELETE FROM item_facet WHERE item=?", [id]);
  r.run("DELETE FROM item_edge WHERE item=? OR peer=?", [id, id]);
  r.run("DELETE FROM source_item WHERE item=?", [id]);
}
const commonClear = [
  "query_row",
  "query_snapshot",
  "stream_delta",
  "item_facet",
  "source_item",
];

function copyFeed(r: Raw, g: Grant, from: number, to: number): FeedRow[] {
  return r
    .all(
      `SELECT d.stream_seq,d.binding,d.delta FROM stream_delta d JOIN source_item i ON i.item=d.binding ${authorized}
       WHERE d.p='work' AND d.audience=? AND d.stream_seq>? AND d.stream_seq<=? ORDER BY d.stream_seq,d.binding`,
      [...grantParams(g), feedAudience, from, to],
    )
    .map((row) => ({
      seq: num(row.stream_seq),
      id: String(row.binding),
      body: String(row.delta),
    }));
}

const copyLayout: Layout = {
  name: "copy",
  tables: sharedTables,
  ddl: () => ["CREATE INDEX read_scope ON source_item(source_kind,repo,item)"],
  writeVersions() {
    // Copy snapshots keep no version rows.
  },
  writeDeltas(r, seq, ids) {
    for (const id of ids)
      r.run(
        `INSERT INTO stream_delta(p,audience,stream_seq,part,revision,binding,delta)
         SELECT 'work',CAST(? AS TEXT),CAST(? AS BIGINT),0,i.evidence_rev,i.item,${bodyOf(false)}
         FROM source_item i WHERE i.item=?`,
        [feedAudience, seq, id],
      );
  },
  publish(r, { watermark, view: v, grant }) {
    r.run(
      `INSERT INTO query_row(p,watermark,sort_tuple,stable_id,body)
       SELECT 'work',CAST(? AS BIGINT),${view[v].tuple},i.item,${bodyOf(true)}
       FROM scope_member m JOIN source_item i ON i.repo=m.resource AND ${view[v].kind}
       WHERE ${scopeOf}`,
      [watermark, ...grantParams(grant)],
    );
  },
  page(r, watermark, after) {
    const q = pageQuery("q.body", "", after);
    return asPage(r.all(q.text, [watermark, ...q.seek]));
  },
  feed: copyFeed,
  prune: commonPrune,
  purge: commonPurge,
  clear(r) {
    for (const t of commonClear) r.run(`DELETE FROM ${t}`);
  },
  faults: {
    duplicate: (r, key) =>
      r.run(
        `INSERT INTO query_row(p,watermark,sort_tuple,stable_id,body)
         SELECT p,watermark,'',stable_id,body FROM query_row WHERE ${rowKey}`,
        key,
      ),
    foreign: (r, { watermark, view: v, grant }) =>
      r.run(
        `INSERT INTO query_row(p,watermark,sort_tuple,stable_id,body)
         SELECT 'work',CAST(? AS BIGINT),'',i.item,${bodyOf(false)} FROM source_item i
         WHERE ${view[v].kind} AND i.repo NOT IN (SELECT m.resource FROM scope_member m WHERE ${scopeOf})
         ORDER BY i.item LIMIT 1`,
        [watermark, ...grantParams(grant)],
      ),
    revise(r, key, fault) {
      const row = r.all(`SELECT body FROM query_row WHERE ${rowKey}`, key)[0];
      const body = reviseBody(row?.body, fault);
      r.run(`UPDATE query_row SET body=? WHERE ${rowKey}`, [body, ...key]);
    },
  },
};

const rowKey = "p='work' AND watermark=? AND sort_tuple=? AND stable_id=?";

/** A body one revision older or newer than the stored one. */
function reviseBody(stored: unknown, fault: "stale" | "newer"): string {
  const body = decodeJson(String(stored), isRevisionBody, "stored body");
  body.evidenceRevision += fault === "stale" ? -1 : 1;
  return JSON.stringify(body);
}

function isRevisionBody(value: unknown): value is { evidenceRevision: number } {
  return (
    isRecord(value) &&
    typeof value.evidenceRevision === "number" &&
    Number.isFinite(value.evidenceRevision)
  );
}

const syntheticVersion = { stale: 0, newer: 2 ** 40 } as const;

const pinLayout: Layout = {
  name: "pin",
  tables: [...sharedTables, "item_version", "item_latest"],
  ddl: () => [
    "CREATE INDEX read_scope ON source_item(source_kind,repo,item)",
    `CREATE TABLE item_version(id TEXT NOT NULL, version BIGINT NOT NULL, repo TEXT NOT NULL,
       work_tuple TEXT, merge_tuple TEXT, body TEXT NOT NULL, PRIMARY KEY(id,version))`,
    `CREATE TABLE item_latest(id TEXT PRIMARY KEY, version BIGINT NOT NULL,
       FOREIGN KEY(id,version) REFERENCES item_version(id,version))`,
    "CREATE INDEX version_work ON item_version(repo,work_tuple,id,version) WHERE work_tuple IS NOT NULL",
    "CREATE INDEX version_merge ON item_version(repo,merge_tuple,id,version) WHERE merge_tuple IS NOT NULL",
    "DROP TABLE query_row",
    `CREATE TABLE query_row(p TEXT NOT NULL, watermark BIGINT NOT NULL, sort_tuple TEXT NOT NULL,
       stable_id TEXT NOT NULL, version BIGINT NOT NULL, PRIMARY KEY(p,watermark,sort_tuple,stable_id),
       FOREIGN KEY(p,watermark) REFERENCES query_snapshot(p,watermark) ON DELETE CASCADE,
       FOREIGN KEY(stable_id,version) REFERENCES item_version(id,version))`,
    "CREATE INDEX pins ON query_row(stable_id,version)",
  ],
  writeVersions(r, seq, ids) {
    for (const id of ids) {
      r.run(
        `INSERT INTO item_version(id,version,repo,work_tuple,merge_tuple,body)
         SELECT i.item,CAST(? AS BIGINT),i.repo,CASE WHEN i.source_kind='issue' THEN ${workTuple} END,
           CASE WHEN ${mergeMember} THEN ${mergeTuple} END,${bodyOf(false)}
         FROM source_item i WHERE i.item=?`,
        [seq, id],
      );
      r.run(
        "INSERT INTO item_latest(id,version) VALUES (?,?) ON CONFLICT(id) DO UPDATE SET version=excluded.version",
        [id, seq],
      );
    }
  },
  writeDeltas(r, seq, ids) {
    for (const id of ids)
      r.run(
        `INSERT INTO stream_delta(p,audience,stream_seq,part,revision,binding,delta)
         SELECT 'work',CAST(? AS TEXT),CAST(? AS BIGINT),0,i.evidence_rev,i.item,json_object('id',i.item,'version',CAST(? AS BIGINT))
         FROM source_item i WHERE i.item=?`,
        [feedAudience, seq, seq, id],
      );
  },
  publish(r, { watermark, view: v, grant }) {
    const column = v === "work" ? "work_tuple" : "merge_tuple";
    r.run(
      `INSERT INTO query_row(p,watermark,sort_tuple,stable_id,version)
       SELECT 'work',CAST(? AS BIGINT),v.${column},v.id,v.version FROM scope_member m
       JOIN item_version v ON v.repo=m.resource AND v.${column} IS NOT NULL
       JOIN item_latest l ON l.id=v.id AND l.version=v.version WHERE ${scopeOf}`,
      [watermark, ...grantParams(grant)],
    );
  },
  page(r, watermark, after) {
    const q = pageQuery(
      "v.body",
      "JOIN item_version v ON v.id=q.stable_id AND v.version=q.version",
      after,
    );
    return asPage(r.all(q.text, [watermark, ...q.seek]));
  },
  feed(r, g, from, to) {
    return r
      .all(
        `SELECT d.stream_seq,d.binding,v.body FROM stream_delta d JOIN source_item i ON i.item=d.binding ${authorized}
         JOIN item_version v ON v.id=d.binding AND v.version=d.stream_seq
         WHERE d.p='work' AND d.audience=? AND d.stream_seq>? AND d.stream_seq<=? ORDER BY d.stream_seq,d.binding`,
        [...grantParams(g), feedAudience, from, to],
      )
      .map((row) => ({
        seq: num(row.stream_seq),
        id: String(row.binding),
        body: String(row.body),
      }));
  },
  prune(r, floor, nowMs) {
    commonPrune(r, floor, nowMs);
    r.run(
      `DELETE FROM item_version WHERE version<?
       AND NOT EXISTS (SELECT 1 FROM item_latest l WHERE l.id=item_version.id AND l.version=item_version.version)
       AND NOT EXISTS (SELECT 1 FROM query_row q WHERE q.stable_id=item_version.id AND q.version=item_version.version)`,
      [floor],
    );
  },
  purge(r, id) {
    commonPurge(r, id);
    r.run("DELETE FROM item_latest WHERE id=?", [id]);
    r.run("DELETE FROM item_version WHERE id=?", [id]);
  },
  clear(r) {
    r.run("DELETE FROM query_row");
    r.run("DELETE FROM item_latest");
    r.run("DELETE FROM item_version");
    for (const t of commonClear.slice(1)) r.run(`DELETE FROM ${t}`);
  },
  faults: {
    duplicate: (r, key) =>
      r.run(
        `INSERT INTO query_row(p,watermark,sort_tuple,stable_id,version)
         SELECT p,watermark,'',stable_id,version FROM query_row WHERE ${rowKey}`,
        key,
      ),
    foreign(r, { watermark, view: v, grant }) {
      const column = v === "work" ? "work_tuple" : "merge_tuple";
      r.run(
        `INSERT INTO query_row(p,watermark,sort_tuple,stable_id,version)
         SELECT 'work',CAST(? AS BIGINT),'',l.id,l.version FROM item_latest l
         JOIN item_version x ON x.id=l.id AND x.version=l.version AND x.${column} IS NOT NULL
         WHERE x.repo NOT IN (SELECT m.resource FROM scope_member m WHERE ${scopeOf}) ORDER BY l.id LIMIT 1`,
        [watermark, ...grantParams(grant)],
      );
    },
    // Point the row at a synthetic version whose body has another revision.
    revise(r, key, fault) {
      const version = syntheticVersion[fault];
      const row = r.all(
        `SELECT v.body FROM query_row q JOIN item_version v ON v.id=q.stable_id AND v.version=q.version
         WHERE q.p='work' AND q.watermark=? AND q.sort_tuple=? AND q.stable_id=?`,
        key,
      )[0];
      r.run(
        `INSERT INTO item_version(id,version,repo,work_tuple,merge_tuple,body)
         SELECT id,CAST(? AS BIGINT),repo,work_tuple,merge_tuple,CAST(? AS TEXT) FROM item_version v WHERE v.id=? AND v.version=
           (SELECT version FROM query_row WHERE ${rowKey})`,
        [version, reviseBody(row?.body, fault), key[2], ...key],
      );
      r.run(`UPDATE query_row SET version=? WHERE ${rowKey}`, [
        version,
        ...key,
      ]);
    },
  },
};

/** Apply a fault to the first row of a stored snapshot, in whichever layout. */
export function corrupt(
  layout: Layout,
  r: Raw,
  fault: Fault,
  snapshot: Snapshot,
) {
  const first = keyOf(r, snapshot.watermark);
  if (!first) throw new Defect("no snapshot row to corrupt");
  const key: RowKey = [
    snapshot.watermark,
    String(first.sort_tuple),
    String(first.stable_id),
  ];
  if (fault === "duplicate") layout.faults.duplicate(r, key);
  else if (fault === "unauthorized") layout.faults.foreign(r, snapshot);
  else layout.faults.revise(r, key, fault);
}

export const layouts = { copy: copyLayout, pin: pinLayout } as const;
