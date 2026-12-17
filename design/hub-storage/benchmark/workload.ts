import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Query, connect } from "./connection.ts";

// Only closed synthetic fixtures are interpolated into SQL.
const ddl = ["authority", "inventory"]
  .map((name) => readFileSync(join(import.meta.dir, `../${name}.sql`), "utf8"))
  .join("\n");
const id = (n: number) => String(n).padStart(3, "0");
const priority = (n: number) => Math.floor(n / 30) % 5;
const body = (n: number, v: number) =>
  JSON.stringify({
    id: id(n),
    repo: n % 30,
    rev: v,
    padding: "x".repeat(1500),
  });
function row(n: number, v: number) {
  return `('${id(n)}',${v},'r${n % 30}',${priority(n)},'${body(n, v)}')`;
}
const range = (n: number) => Array.from({ length: n }, (_, i) => i);
const visible = (u: number, rev: number, repo: number) =>
  (repo + u) % 30 >= 3 && !(rev === 2 && repo === 3);
export function grant(u: number, rev: number) {
  const resources = range(30)
    .filter((r) => visible(u, rev, r))
    .map((r) => `('directory','u${u}',${rev},'g${u}-${rev}','repo','r${r}')`);
  return `insert into access_revision values ('directory','u${u}',${rev},null,'g${u}-${rev}','{}',9999999999999,1)
 on conflict (p,subject) do update set grant_rev=excluded.grant_rev,scope_digest=excluded.scope_digest;
 insert into scope_member values ${resources.join(",")};`;
}
export async function setup(q: Query, refs: boolean) {
  const versioned = ddl.replace(
    "stable_id TEXT NOT NULL, body TEXT NOT NULL",
    "stable_id TEXT NOT NULL, ver BIGINT NOT NULL, FOREIGN KEY(stable_id,ver) REFERENCES projection",
  );
  assert.notEqual(ddl, versioned);
  await q(`begin;
 create table projection(id text, ver bigint, repo text not null, priority integer not null, body text not null,primary key(id,ver));
 create table latest(id text primary key, ver bigint not null, foreign key(id,ver) references projection);
 create index projected on projection(repo,priority,id,ver);
 ${refs ? versioned : ddl}
 ${refs ? "create index pins on query_row(stable_id,ver);" : ""}
 insert into partition_head values('work','work',0,null,null);
 insert into projection values ${range(500)
   .map((n) => row(n, 0))
   .join(",")};
 insert into latest select id,ver from projection;
 ${range(10)
   .map((i) => grant(i, 1))
   .join("\n")}
 commit`);
}
export const clock = () => performance.now();
export function stats(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const at = (p: number) =>
    Number(sorted[Math.ceil(values.length * p) - 1]?.toFixed(2));
  return {
    n: sorted.length,
    p50: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
    max: at(1),
  };
}
export async function until(deadline: number) {
  const wait = deadline - Date.now();
  if (wait > 0) await Bun.sleep(wait);
}
export async function write(target: string, start: number, seconds: number) {
  const { query: q, close } = connect(target);
  const sqlite = target.endsWith(".sqlite");
  const begin = sqlite
    ? "begin immediate"
    : "begin; select p from partition_head where p='work' for update";
  const lock: number[] = [],
    elapsed: number[] = [],
    lag: number[] = [];
  try {
    await q("select 1");
    for (let i = 1; i <= 20 * seconds; i++) {
      const due = start + (i - 1) * 50;
      await until(due);
      const n = (i - 1) % 500,
        t = clock();
      await q(begin);
      lock.push(clock() - t);
      const receipt = `insert into observation(p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,host_id,details)
 values('work','usage','e${i}',1,'r${n % 30}',${due},${due},'full','h${(i - 1) % 50}','{}') on conflict do nothing;`;
      await q(`insert into projection values ${row(n, i)};
 update latest set ver=${i} where id='${id(n)}';
 update partition_head set applied_seq=${i} where p='work';
 ${receipt}${i === 21 ? receipt : ""}commit`);
      elapsed.push(clock() - t);
      lag.push(Date.now() - due);
    }
    return {
      lock: stats(lock),
      write: stats(elapsed),
      scheduledToCommit: stats(lag),
    };
  } finally {
    close();
  }
}
const ordered = range(500).sort((a, b) => priority(a) - priority(b) || a - b);
export function checkPage(
  rows: string[],
  user: number,
  rev: number,
  seq: number,
  offset: number,
) {
  const allowed = ordered.filter((n) => visible(user, rev, n % 30));
  const expected = allowed.slice(offset, offset + 50).map((n) => {
    const newest = n + 1 + 500 * Math.floor((seq - n - 1) / 500);
    return `${priority(n)}|${id(n)}|${body(n, Math.max(0, newest))}`;
  });
  assert.deepEqual(rows, expected);
  return allowed.length;
}
