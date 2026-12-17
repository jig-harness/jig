import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  finishAll,
  isolatedPostgres,
  withCleanup,
} from "../trial/isolation.ts";
import { type Query, connect } from "./connection.ts";
import {
  checkPage,
  clock,
  grant,
  setup,
  stats,
  until,
  write,
} from "./workload.ts";

const seconds = process.argv.includes("--smoke") ? 10 : 60;

type Page = { u: number; mark: number; rev: number; seq: number; seek: string };
function valid({ mark, u }: Page, round: number) {
  return `select count(*) from query_snapshot s join access_revision a
 on a.p='directory' and a.subject=s.principal and a.grant_rev=s.grant_rev and a.scope_digest=s.scope_digest
 where a.enabled=1 and s.p='work' and s.watermark=${mark} and s.principal='u${u}' and s.valid_until>${round}`;
}
function read(refs: boolean, mark: number, seek = "") {
  return `select sort_tuple,stable_id,body from query_row q
 ${refs ? "join projection v on v.id=q.stable_id and v.ver=q.ver" : ""}
 where q.p='work' and q.watermark=${mark} ${seek}
 order by sort_tuple,stable_id limit 50`;
}
async function size(q: Query, sqlite: boolean) {
  const names = "'projection','latest','query_row','query_snapshot'";
  const sql = sqlite
    ? `select sum(pgsize) from dbstat where name in (select name from sqlite_master where tbl_name in (${names}))`
    : `select sum(pg_total_relation_size(oid)) from pg_class where relnamespace='public'::regnamespace and relname in (${names})`;
  return Number((await q(sql))[0]) / 1024;
}

function measure(q: Query, refs: boolean, sqlite: boolean, base: number) {
  const begin = sqlite
    ? "begin immediate"
    : "begin isolation level repeatable read";
  const lastReady: number[] = [],
    first: number[] = [],
    second: number[] = [],
    prune: number[] = [],
    fold: number[] = [];
  const pruneVersions = `delete from projection where not exists(select 1 from latest l where l.id=projection.id and l.ver=projection.ver)
 ${refs ? "and not exists(select 1 from query_row r where r.stable_id=projection.id and r.ver=projection.ver)" : ""}`;

  return {
    q,
    refs,
    sqlite,
    base,
    begin,
    pruneVersions,
    lastReady,
    first,
    second,
    prune,
    fold,
    retained: 0,
    narrowed: 0,
    interleaved: 0,
    rewritten: 0,
    liveKiB: 0,
  };
}
type Run = ReturnType<typeof measure>;

async function checkPins(run: Run, round: number) {
  const { q, refs, pruneVersions, sqlite, base } = run;
  // Attempt collection with live pins before reading the next page.
  await q(pruneVersions);
  if (refs) {
    const stale = await q(
      "select count(*) from query_row r join latest l on r.stable_id=l.id join projection v on v.id=r.stable_id and v.ver=r.ver where l.ver<>r.ver",
    );
    run.retained += Number(stale[0]);
  }
  if (round === 1) run.liveKiB = (await size(q, sqlite)) - base;
}

async function continuation(run: Run, p: Page, round: number) {
  const { q, refs, second } = run;
  // A previously issued page remains valid only within its authorization and two-tick expiry.
  const t = clock();
  const rows = await q(read(refs, p.mark, p.seek));
  const revoke = round === 2 && p.u === 0;
  if (revoke) await q(`begin;${grant(0, 2)}commit`);
  const allowed = (await q(valid(p, round * 2 - 1)))[0] === "1";
  assert.equal(allowed, !revoke);
  if (!allowed) {
    run.narrowed++;
    return;
  }
  second.push(clock() - t);
  checkPage(rows, p.u, p.rev, p.seq, 50);
  const latest = Number(
    (await q("select applied_seq from partition_head where p='work'"))[0],
  );
  if (latest > p.seq) run.rewritten++;
}

async function expire({ q, pruneVersions, prune }: Run, round: number) {
  const t = clock();
  await q(`begin;
 delete from query_snapshot where valid_until<=${round * 2};
 ${pruneVersions};
 commit`);
  prune.push(clock() - t);
  assert.equal((await q("select count(*) from query_row"))[0], "0");
}

async function foldMetrics({ q, fold }: Run, round: number) {
  const t0 = clock();
  await q(`begin;
 delete from period_summary;
 insert into period_summary
 select 'work',binding,'day',0,'usage','v1','{}',1,cast(count(*) as text),null
 from observation group by binding;
 commit`);
  fold.push(clock() - t0);
  // Compare a scoped total with an independent count of synthesized receipts.
  if (round >= 2) {
    const totals =
      await q(`select sum(cast(stats as integer)) from period_summary union all
            select sum(cast(stats as integer)) from period_summary x join scope_member m on x.binding=m.resource
            join access_revision a on m.subject=a.subject and m.grant_rev=a.grant_rev and m.scope_digest=a.scope_digest
            where m.subject='u0' and m.facet='repo' order by 1 desc`);
    const n = Number(totals[0]);
    assert.equal(
      Number(totals[1]),
      Array.from({ length: n }, (_, i) => (i % 500) % 30).filter((r) => r >= 4)
        .length,
    );
  }
}

async function firstPage(
  { q, refs, begin, first }: Run,
  round: number,
  u: number,
) {
  const mark = 10 * round + u;
  const t = clock();
  await q(`${begin};
 insert into query_snapshot
 select 'work',subject,grant_rev,scope_digest,'viewer','work.list','priority',${mark},cast(applied_seq as text),${2 * round + 2}
 from access_revision a join partition_head h on h.p='work'
 where a.p='directory' and a.subject='u${u}' and a.enabled=1;
 insert into query_row
 select s.p,s.watermark,cast(v.priority as text),v.id,${refs ? "v.ver" : "v.body"}
 from query_snapshot s join scope_member m on m.p='directory' and m.subject=s.principal
 and m.grant_rev=s.grant_rev and m.scope_digest=s.scope_digest and m.facet='repo'
 join projection v on v.repo=m.resource join latest l on l.id=v.id and l.ver=v.ver
 where s.p='work' and s.watermark=${mark} order by 3,4;
 commit`);
  const rows = await q(read(refs, mark));
  const rev = u === 0 && round >= 2 ? 2 : 1;
  const seq = Number(
    (
      await q(
        `select stream_heads from query_snapshot where p='work' and watermark=${mark}`,
      )
    )[0],
  );
  const p = { u, mark, seq, rev, seek: "" };
  assert.equal((await q(valid(p, round * 2)))[0], "1");
  first.push(clock() - t);
  await verifySnapshot(q, p, rows);
  return p;
}

async function verifySnapshot(q: Query, p: Page, rows: string[]) {
  const { u, mark, rev, seq } = p;
  assert.ok(Number.isInteger(seq) && seq >= 0 && seq <= 20 * seconds);
  const count = checkPage(rows, u, rev, seq, 0);
  assert.equal(
    Number(
      (
        await q(
          `select count(*) from query_row where p='work' and watermark=${mark}`,
        )
      )[0],
    ),
    count,
  );
  const last = rows.at(-1)?.split("|");
  assert.ok(last);
  p.seek = `and (sort_tuple,stable_id)>('${last[0]}','${last[1]}')`;
}

async function firstPages(run: Run, round: number) {
  await foldMetrics(run, round);
  const queued = clock();
  const pages: Page[] = [];
  for (let u = 0; u < 10; u++) pages.push(await firstPage(run, round, u));
  if (pages.at(-1)?.seq !== pages[0]?.seq) run.interleaved++;
  run.lastReady.push(clock() - queued);

  return pages;
}

async function exercise(run: Run, start: number) {
  await until(start);
  for (let round = 0; round < seconds; round++) {
    const pages = await firstPages(run, round);
    const next = round + 1;
    await until(start + next * 1000);
    await checkPins(run, next);
    for (const page of pages) await continuation(run, page, next);
    await expire(run, next);
  }
}
async function report(run: Run, engine: string[], output: string) {
  const {
    q,
    refs,
    sqlite,
    first,
    lastReady,
    second,
    prune,
    fold,
    base,
    liveKiB,
    retained,
    narrowed,
    rewritten,
    interleaved,
  } = run;
  assert.equal(
    (await q("select count(*) from observation"))[0],
    String(20 * seconds),
  );
  assert.equal(
    (await q("select count(distinct host_id) from observation"))[0],
    "50",
  );
  assert.equal(narrowed, 1);
  assert.ok(rewritten > 0);
  if (refs) assert.ok(retained > 0);
  console.log(
    JSON.stringify({
      engine,
      refs,
      seconds,
      first: stats(first),
      group: stats(lastReady),
      second: stats(second),
      prune: stats(prune),
      fold: stats(fold),
      base,
      liveKiB,
      finalKiB: (await size(q, sqlite)) - base,
      retained,
      narrowed,
      rewritten,
      interleaved,
      ...JSON.parse(output),
    }),
  );
}

async function run(target: string, refs: boolean) {
  const { query: q, close } = connect(target);
  const sqlite = target.endsWith(".sqlite");
  try {
    await setup(q, refs);
    const engine = await q(
      sqlite ? "select sqlite_version()" : "select version()",
    );
    const base = await size(q, sqlite);
    const start = Date.now() + 1000;
    const writer = Bun.spawn(
      [
        process.execPath,
        import.meta.path,
        "--write",
        target,
        String(start),
        String(seconds),
      ],
      { stdout: "pipe", stderr: "inherit" },
    );
    try {
      const runStats = measure(q, refs, sqlite, base);
      await exercise(runStats, start);
      const output = await new Response(writer.stdout).text();
      assert.equal(await writer.exited, 0);

      await report(runStats, engine, output);
    } finally {
      if (writer.exitCode === null) {
        writer.kill();
        await writer.exited;
      }
    }
  } finally {
    close();
  }
}

if (process.argv[2] === "--write") {
  const target = process.argv[3];
  assert.ok(target);
  console.log(
    JSON.stringify(
      await write(target, Number(process.argv[4]), Number(process.argv[5])),
    ),
  );
} else {
  const dir = mkdtempSync(join(homedir(), ".jig-bench-"));
  await withCleanup(
    async () => {
      for (const refs of process.argv.includes("--reverse")
        ? [true, false]
        : [false, true]) {
        await finishAll([
          run(join(dir, `${refs}.sqlite`), refs),
          isolatedPostgres("bench", (t) => run(t, refs)),
        ]);
      }
    },
    () => rmSync(dir, { recursive: true, force: true }),
  );
}
