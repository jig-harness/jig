// Disposable fixtures only. SQL literals are generated from closed trial cases.
import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import {
  docker,
  finishAll,
  isolatedPostgres,
  withCleanup,
} from "./isolation.ts";
import { spawn } from "node:child_process";
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { expectSpawnKilled } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { checkConsumedTime, postgresAuthority } from "./consumed-time.ts";

type Query = (sql: string) => Promise<string>;
const sha = (s: string) =>
  `sha256:${createHash("sha256").update(s).digest("hex")}`;
const setup = `
create table work(instance text primary key, seq integer, claimed integer, stopped integer, allowed integer, effect text, budget integer);
insert into work values ('a',0,0,0,1,'reserved',2);
create table outcomes(op text, k text, digest text, receipt text, primary key (op,k));`;
const initial =
  "update partition_head set applied_seq=0,entry_digest='root' where p='work'; update work set seq=0, claimed=0, stopped=0, allowed=1, effect='reserved', budget=2; delete from outcomes";
const commands = {
  claim: "claimed=1",
  stop: "stopped=1",
  narrow: "allowed=0",
  consume: "effect='possibly-sent'",
  settle: "effect='confirmed'",
  retry: "budget=budget-1",
};
type Op = keyof typeof commands;
type Event = {
  instance: string;
  partition: string;
  op: Op;
  key: string;
  digest: string;
  receipt: string;
  prev: number;
  seq: number;
  token: number;
};
function change(op: Op, key: string, prev: number, token: number): Event {
  return {
    instance: "a",
    partition: "work",
    op,
    key,
    digest: sha(op),
    receipt: `r${prev + 1}`,
    prev,
    seq: prev + 1,
    token,
  };
}
function write(e: Event, hash: string) {
  return `update work set seq=${e.seq},${commands[e.op]} where seq=${e.prev} and instance='a';
 update partition_head set applied_seq=${e.seq},entry_digest='${hash}' where p='work' and applied_seq=${e.prev};
 insert into outcomes values ('${e.op}','${e.key}','${e.digest}','${e.receipt}')`;
}
const sqliteLock = "begin immediate";
const pgLock =
  "begin isolation level read committed; select p from partition_head where p='work' for update";

if (process.argv[2] === "--writer") {
  const file = process.argv[3];
  assert.ok(file);
  const db = new Database(file, { create: false });
  db.exec(sqliteLock);
  console.log("locked");
  const input = createInterface({ input: process.stdin })[
    Symbol.asyncIterator
  ]();
  const hash = (await input.next()).value;
  assert.ok(hash);
  assert.match(hash, /^sha256:[a-f0-9]{64}$/);
  db.exec(write(change("consume", "admit", 0, 1), hash));
  console.log("uncommitted");
  await input.next();
  assert.fail("expected writer interruption");
}

function connectionPool(container: string, dir: string, pg: boolean) {
  const file = join(dir, "local.sqlite");
  const clients: (() => void)[] = [];
  function connect(): Query {
    if (!pg) {
      const db = new Database(file);
      clients.push(() => db.close());
      db.exec("pragma busy_timeout=0");
      return async (sql) => {
        if (/^select|^with/i.test(sql))
          return db
            .query(sql)
            .values()
            .map((row) => row.join("|"))
            .join("\n");
        db.exec(sql);
        return "";
      };
    }
    const proc = spawn("docker", [
      "exec",
      "-i",
      container,
      "psql",
      "-XqAt",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "postgres",
    ]);
    clients.push(() => proc.stdin.end());
    const lines = createInterface({ input: proc.stdout })[
      Symbol.asyncIterator
    ]();
    proc.stderr.pipe(process.stderr, { end: false });
    return async (sql) => {
      proc.stdin.write(`${sql};\n\\echo END\n`);
      const rows = [];
      for (;;) {
        const line = await lines.next();
        assert.ok(!line.done, "psql disconnected");
        if (line.value === "END") return rows.join("\n");
        rows.push(line.value);
      }
    };
  }

  return {
    file,
    connect,
    close() {
      for (const close of clients) close();
    },
  };
}

function recoveryLog(dir: string, pg: boolean) {
  const anchor = new Database(
    join(dir, pg ? "pg-log.sqlite" : "lite-log.sqlite"),
  );
  anchor.exec(`pragma synchronous=FULL; pragma foreign_keys=ON;
 ${readFileSync(join(import.meta.dir, "../anchor.sql"), "utf8")}
 insert into coordinator values('a',1,0);
 insert into anchor_head values('a','work',0,'root')`);
  const head = () => {
    const state = anchor
      .query<{ token: number; head: number; digest: string }, []>(
        "select coordinator_fence_token token, seq head,digest from coordinator join anchor_head using(instance_id) where instance_id='a' and p='work'",
      )
      .get();
    assert.ok(state);
    return state;
  };
  const append = anchor.transaction((e: Event) => {
    const prev = head().digest;
    const payload = JSON.stringify(e);
    const hash = sha(prev + payload);
    const result = anchor.run(
      `update anchor_head set seq=seq+1,digest=? where instance_id=? and p=?
   and (select coordinator_fence_token from coordinator where instance_id=anchor_head.instance_id)=? and seq=? and seq+1=?`,
      [hash, e.instance, e.partition, e.token, e.prev, e.seq],
    );
    assert.equal(result.changes, 1, "fenced");
    anchor.run("insert into recovery_entry values(?,?,?,?,?,?,?,1,?,?,?,?)", [
      e.instance,
      e.partition,
      e.seq,
      e.token,
      e.prev,
      prev,
      hash,
      e.receipt,
      e.op === "consume" ? null : e.key,
      e.digest,
      payload,
    ]);
  });
  // Model the compare inside the signing boundary. No signature leaves this trial.
  const release = anchor.transaction((token: number) => {
    assert.equal(token, head().token, "stale at emission");
  });

  return { anchor, head, append, release };
}

type Log = ReturnType<typeof recoveryLog>;
async function apply(q: Query, e: Event, hash: string) {
  await q(write(e, hash));
  assert.equal(
    await q(
      "select applied_seq,entry_digest from partition_head where p='work'",
    ),
    `${e.seq}|${hash}`,
  );
  assert.equal(
    await q("select seq from work where instance='a'"),
    String(e.seq),
  );
}

function permits(op: Op, state: string[]) {
  const [, claimed, stopped, allowed, effect, budget] = state;

  const available = allowed !== "0" && stopped !== "1";
  const eligible: Record<Op, boolean> = {
    claim: available && claimed !== "1",
    consume: available && effect === "reserved",
    settle: effect === "possibly-sent",
    retry: budget !== "0",
    stop: true,
    narrow: true,
  };
  return eligible[op];
}

function existingOutcome(old: string, digest: string) {
  const [stored, receipt] = old.split("|");
  return stored === digest ? `status-${receipt}` : "key-reused";
}

function atHead(
  before: { head: number; token: number },
  seq: number,
  token: number,
) {
  return seq === before.head && token === before.token;
}

// Called with the local partition locked. Return a status only on duplicate.
async function decide(
  { head, append }: Log,
  q: Query,
  op: Op,
  key: string,
  token = 1,
  digest = sha(op),
) {
  const state = (
    await q(
      "select seq,claimed,stopped,allowed,effect,budget from work where instance='a'",
    )
  ).split("|");

  const seq = Number(state[0]);
  const before = head();
  if (!atHead(before, seq, token)) return "paused";
  const old = await q(
    `select digest,receipt from outcomes where op='${op}' and k='${key}'`,
  );
  if (old) return existingOutcome(old, digest);

  if (!permits(op, state)) return "refused";
  assert.equal(digest, sha(op));
  const e = change(op, key, seq, token);
  append.immediate(e);
  await apply(q, e, head().digest);
  return e.receipt;
}

async function checkCheckpoint(anchor: Database, a: Query, end: number) {
  const prev = Number(await a("select seq from work where instance='a'"));
  assert.ok(Number.isInteger(prev));
  assert.ok(prev >= 0 && prev <= end, "rollback detected");
  const hash =
    prev === 0
      ? "root"
      : anchor
          .query<{ entry_digest: string }, [number]>(
            "select entry_digest from recovery_entry where seq=?",
          )
          .get(prev)?.entry_digest;
  assert.ok(hash);
  assert.equal(
    await a(
      "select applied_seq,entry_digest from partition_head where p='work'",
    ),
    `${prev}|${hash}`,
  );

  return { prev, hash };
}

async function replayEntry(
  anchor: Database,
  a: Query,
  prev: number,
  hash: string,
) {
  const row = anchor
    .query<{ payload: string; hash: string; prior: string }, [number]>(
      "select decided_transition payload,entry_digest hash, prev_digest prior from recovery_entry where instance_id='a' and p='work' and version=1 and seq=?",
    )
    .get(prev + 1);
  assert.ok(
    row && row.prior === hash && sha(hash + row.payload) === row.hash,
    "missing or corrupt",
  );
  const e = JSON.parse(row.payload);
  assert.ok(Object.hasOwn(commands, e.op) && /^[a-z]+$/.test(e.key));
  assert.deepEqual(e, change(e.op, e.key, prev, e.token));
  await apply(a, e, row.hash);

  return row.hash;
}

async function recover({ anchor, head }: Log, a: Query, lock: string) {
  await a(lock);
  try {
    anchor.exec(
      "update coordinator set coordinator_fence_token=coordinator_fence_token+1",
    );
    const tail = head();

    let { prev, hash } = await checkCheckpoint(anchor, a, tail.head);
    for (; prev < tail.head; prev++)
      hash = await replayEntry(anchor, a, prev, hash);
    assert.equal(hash, tail.digest);
    await a("commit");
    return tail.token;
  } catch (err) {
    await a("rollback");
    throw err;
  }
}

function session(container: string, dir: string, pg: boolean) {
  const pool = connectionPool(container, dir, pg);
  const { connect } = pool;
  const log = recoveryLog(dir, pg);
  const a = connect(),
    b = connect(),
    observe = connect();
  const resetLog =
    "delete from recovery_entry; update coordinator set coordinator_fence_token=1; update anchor_head set seq=0,digest='root'";
  const lock = pg ? pgLock : sqliteLock;
  async function reset() {
    log.anchor.exec(resetLog);
    await a(initial);
  }

  return {
    ...pool,
    ...log,
    container,
    pg,
    a,
    b,
    observe,
    lock,
    reset,
    decide: decide.bind(null, log),
    replay: () => recover(log, a, lock),
  };
}
type Session = ReturnType<typeof session>;

async function loadSchema({ a, container, pg }: Session) {
  const authority = readFileSync(
    join(import.meta.dir, "../authority.sql"),
    "utf8",
  );
  await a(pg ? postgresAuthority(authority) : authority);
  await a(readFileSync(join(import.meta.dir, "../inventory.sql"), "utf8"));
  await a(
    "insert into partition_head(p,kind,applied_seq) values('work','work',0)",
  );
  if (pg) {
    docker("exec", container, "createdb", "-U", "postgres", "trial_anchor");
    docker(
      "exec",
      container,
      "psql",
      "-Xq",
      "-U",
      "postgres",
      "-d",
      "trial_anchor",
      "-v",
      "ON_ERROR_STOP=1",
      "-c",
      readFileSync(join(import.meta.dir, "../anchor.sql"), "utf8"),
    );
  }
  console.log("fresh authority, inventory and independent anchor DDL passed");
  await a(setup);
  console.log(await a(pg ? "select version()" : "select sqlite_version()"));
}

async function contender({ pg, a, b, observe, lock }: Session) {
  if (!pg)
    return async (commitFirst: () => Promise<void>) => {
      await assert.rejects(b(lock), /locked/);
      await commitFirst();
      await b(lock);
    };
  const pid = await a("select pg_backend_pid()");
  const waiter = await b("select pg_backend_pid()");
  await b("set statement_timeout='10s'");
  async function waitForLock() {
    const deadline = Date.now() + 5000;
    while (
      (await observe(`select ${pid}=any(pg_blocking_pids(${waiter}))`)) !== "t"
    )
      assert.ok(Date.now() < deadline, "no blocked waiter");
  }
  return (commitFirst: () => Promise<void>) =>
    // Observe both outcomes immediately. The statement timeout bounds a
    // blocked waiter even when observation or the first commit fails.
    finishAll([b(lock), waitForLock().then(commitFirst)]);
}

async function race(db: Session) {
  const { a, b, observe, lock, reset, decide, head } = db;
  const contend = await contender(db);
  for (const [first, second, expected] of [
    ["claim", "claim", "refused"],
    ["stop", "consume", "refused"],
    ["narrow", "consume", "refused"],
    ["consume", "stop", "r2"],
    ["consume", "narrow", "r2"],
  ] as const) {
    await reset();
    await a(lock);
    await contend(async () => {
      assert.equal(await decide(a, first, "first"), "r1");
      await a("commit");
    });
    assert.equal(await decide(b, second, "second"), expected);
    await b("commit");
    assert.equal(head().head, expected === "refused" ? 1 : 2);
    assert.equal(
      await observe("select seq,effect from work"),
      expected === "refused" ? "1|reserved" : "2|possibly-sent",
    );
    console.log(first, second, expected);
  }
}

async function checkTimeout({ reset, replay, release, append, head }: Session) {
  await reset();
  // Timeout before an append landed. Fence first, then inspect the empty tail.
  const next = await replay();
  assert.throws(() => release.immediate(1), /stale at emission/);
  release.immediate(next);
  assert.throws(() => append.immediate(change("stop", "late", 0, 1)), /fenced/);
  assert.equal(head().head, 0);
}

async function interrupt({
  reset,
  pg,
  connect,
  file,
  lock,
  append,
  observe,
  head,
}: Session) {
  await reset();
  const e = change("consume", "admit", 0, 1);
  if (pg) {
    const victim = connect();
    const id = await victim("select pg_backend_pid()");
    await victim(lock);
    append.immediate(e);
    await apply(victim, e, head().digest);
    assert.equal(await observe(`select pg_terminate_backend(${id},3000)`), "t");
  } else {
    const child = spawn(
      process.execPath,
      [import.meta.path, "--writer", file],
      { timeout: 10000 },
    );

    let stderr = "";
    child.on("error", (e) => {
      stderr += e.message;
    });
    child.stdin.on("error", (e) => {
      stderr += e.message;
    });
    let stdout = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr += chunk;
    });
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      stdout += chunk;
    });
    const killed = new Promise<void>((resolve) =>
      child.once("close", () => resolve()),
    );
    await withCleanup(
      async () => {
        const lines = createInterface({ input: child.stdout })[
          Symbol.asyncIterator
        ]();
        assert.equal((await lines.next()).value, "locked");
        append.immediate(e);
        child.stdin.write(`${head().digest}\n`);
        assert.equal((await lines.next()).value, "uncommitted");
      },
      async () => {
        child.kill("SIGKILL");
        await killed;
        expectSpawnKilled({ exitCode: child.exitCode, stdout, stderr });
      },
    );
  }
}

async function reconcile({ a, lock, decide, replay, append }: Session) {
  assert.equal(await a("select seq,effect from work"), "0|reserved");
  await a(lock);
  assert.equal(await decide(a, "consume", "second"), "paused");
  await a("rollback");
  const token = await replay();
  assert.equal(await a("select seq,effect from work"), "1|possibly-sent");
  assert.throws(
    () => append.immediate(change("stop", "stale", 1, 1)),
    /fenced/,
  );
  assert.throws(
    () => append.immediate(change("stop", "stale", 0, token)),
    /fenced/,
  );
  assert.throws(
    () =>
      append.immediate({
        ...change("stop", "stale", 1, token),
        instance: "b",
      }),
    /fenced/,
  );
  await a(lock);
  assert.equal(
    await a("select receipt from outcomes where op='consume' and k='admit'"),
    "r1",
  );
  assert.equal(await decide(a, "consume", "other", token), "refused");
  assert.equal(await decide(a, "settle", "proof", token), "r2");
  await a("commit");

  return token;
}

async function restore(
  { a, lock, decide, replay, anchor }: Session,
  token: number,
) {
  // A pending retry loses its reply, then access narrows. Restore the empty baseline.
  await a(lock);
  assert.equal(await decide(a, "retry", "request", token), "r3");
  await a("commit");
  await a(lock);
  assert.equal(await decide(a, "retry", "request", token), "status-r3");
  assert.equal(
    await decide(a, "retry", "request", token, sha("other payload")),
    "key-reused",
  );
  assert.equal(await decide(a, "narrow", "disable", token), "r4");
  await a("commit");
  await a(initial);
  await replay();
  await replay();
  assert.equal(
    await a("select seq,effect,allowed,budget from work"),
    "4|confirmed|0|1",
  );
  assert.equal(await a("select receipt from outcomes where k='request'"), "r3");
  await a(initial);
  anchor.exec("update recovery_entry set decided_transition='{}' where seq=3");
  await assert.rejects(replay(), /missing or corrupt/);
  assert.equal(await a("select seq from work"), "0");

  anchor.exec("delete from recovery_entry where seq=3");
  await assert.rejects(replay(), /missing or corrupt/);
  assert.equal(await a("select seq from work"), "0");
  console.log(
    "rollback, stale fence, receipt, settlement, restore, missing entry passed",
  );
}

async function trial(container: string, dir: string, pg: boolean) {
  const db = session(container, dir, pg);
  try {
    await loadSchema(db);
    await checkConsumedTime(db.a, pg ? container : undefined);
    await race(db);
    await checkTimeout(db);
    await interrupt(db);
    const token = await reconcile(db);
    await restore(db, token);
    await pages(db.a, db.b);
  } finally {
    db.close();
    db.anchor.close();
  }
}

async function scope(q: Query) {
  const rows = (await q("select repo,rev from access_map order by repo"))
    .split("\n")
    .map((row) => row.split("|"));
  const repositories = rows.map((row) => row[0]);
  return [
    rows[0]?.[1],
    sha(
      JSON.stringify({
        capabilities: ["work.read"],
        fleetScope: "none",
        repositories,
        teamIds: [],
        visibleHostIds: [],
      }),
    ),
  ];
}

function pageReader(q: Query) {
  const key = randomBytes(32);
  const mac = (s: string) => createHmac("sha256", key).update(s).digest();
  return async function page(
    cursor = "",
    query = "priority ASC",
    beforeEmit?: () => Promise<void>,
  ) {
    const grant = await scope(q);
    const context = [
      "a",
      "viewer",
      "work.list",
      "person",
      ...grant,
      sha(query),
      1,
    ];
    let seek = "";
    if (cursor) {
      const bytes = Buffer.from(cursor, "base64url");
      const body = bytes.subarray(32).toString();
      assert.ok(
        timingSafeEqual(mac(body), bytes.subarray(0, 32)),
        "cursor-invalid",
      );
      const [prior, priority, id] = JSON.parse(body);
      assert.deepEqual(prior.slice(4, 6), grant, "grant-changed");
      assert.deepEqual(prior, context, "cursor-invalid");
      seek = `and (priority,id)>(${priority},'${id}')`;
    }
    const visible =
      "with visible as materialized (select i.* from access_map g join inventory i on g.repo=i.repo where mark=1)";
    const rows = (
      await q(
        `${visible} select priority,id from visible where 1=1 ${seek} order by priority,id limit 3`,
      )
    ).split("\n");
    const count = await q(`${visible} select count(*) from visible`);
    const slice = rows.slice(0, 2);
    const last = slice.at(-1);
    assert.ok(last);
    const body = JSON.stringify([context, ...last.split("|")]);
    await beforeEmit?.();
    assert.deepEqual(await scope(q), grant, "grant-changed");
    return {
      slice,
      count,
      next:
        rows.length > 2
          ? Buffer.concat([mac(body), Buffer.from(body)]).toString("base64url")
          : "",
    };
  };
}

async function pages(q: Query, writer: Query) {
  await q(`create table access_map(repo text primary key, rev integer);
 insert into access_map values('one',1),('two',1);
 create table inventory(mark integer, repo text, priority integer, id text, primary key(mark,id));
 create index by_priority on inventory(mark,repo,priority,id);
 insert into inventory values(1,'private',0,'a'),(1,'one',1,'b'),(1,'one',1,'c'),(1,'two',1,'d'),(1,'two',2,'e')`);

  const page = pageReader(q);
  const p = await page();
  assert.deepEqual(p.slice, ["1|b", "1|c"]);
  assert.equal(p.count, "4");
  await writer("insert into inventory values(2,'two',0,'z')");
  assert.deepEqual(await page(p.next), {
    slice: ["1|d", "2|e"],
    count: "4",
    next: "",
  });
  await assert.rejects(page(p.next, "priority DESC"), /cursor-invalid/);
  await assert.rejects(
    page((p.next.startsWith("A") ? "B" : "A") + p.next.slice(1)),
    /cursor-invalid/,
  );
  await assert.rejects(
    page(p.next, undefined, async () => {
      await writer("delete from access_map where repo='two'");
    }),
    /grant-changed/,
  );
  await assert.rejects(page(p.next), /grant-changed/);
  assert.equal((await page()).count, "2");
  console.log(
    "tied pages, hidden rows, watermark, tamper, query, grant change passed",
  );
}

const dir = mkdtempSync(join(tmpdir(), "jig-trial-"));

await withCleanup(
  () =>
    isolatedPostgres("trial", async (container) => {
      await trial(container, dir, false);
      await trial(container, dir, true);
    }),
  () => rmSync(dir, { recursive: true, force: true }),
);
