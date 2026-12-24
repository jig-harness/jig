// Scope: what one `health.use` read costs the Hub's event loop, counted in
// rows and steps rather than milliseconds: launches read through each attempt's
// own token lines, host reports read once and then only the new ones, slot time
// found without walking every report per launch, and the work done in pieces
// that one read shares among all pages asking at once.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/bun-sqlite";
import type { SQL } from "drizzle-orm/sql";
import {
  type AccountUse,
  accountUseOperations,
  EFFECT_PIECE,
  type Launch,
  launchesQuery,
  periodOf,
  STATUS_PIECE,
} from "../../packages/hub/src/storage/account-use.ts";
import { healthUseHandler } from "../../packages/hub/src/viewer/health-use.ts";
import { attemptOnHub } from "./hub-effects-fixture.ts";
import { DAY, HOUR } from "./hub-viewer-requests.ts";

const MINUTE = 60_000;

/** Reads through `db`, counting the rows each statement returns by its text. */
function counted(db: ReturnType<typeof drizzle>) {
  const rows = new Map<string, number>();
  const text = (query: SQL) =>
    (
      db as unknown as { dialect: { sqlToQuery(q: SQL): { sql: string } } }
    ).dialect.sqlToQuery(query).sql;
  return {
    rows,
    read: {
      all<T>(query: SQL): T[] {
        const found = db.all<T>(query);
        const statement = text(query);
        const key =
          statement.includes("'host-status'") &&
          statement.includes("AS sequence")
            ? "status"
            : "other";
        rows.set(key, (rows.get(key) ?? 0) + found.length);
        return found;
      },
      run: db.run.bind(db),
    } as Parameters<typeof accountUseOperations>[0],
  };
}

test("each launch reads its model through its attempt's own reports, never every token line", () => {
  using db = new Database(":memory:");
  const reader = drizzle(db);
  // The plan, not the clock: SQLite must reach token_line by its whole key.
  db.exec(`CREATE TABLE effect(p,reservation,work_id,attempt_no,effect_kind,target_body,status,evidence,consumed_ms,PRIMARY KEY(p,reservation));
    CREATE TABLE attempt(p,work_id,attempt_no,host_id,boot,terminal,proposal,PRIMARY KEY(p,work_id,attempt_no));
    CREATE TABLE observation(p,source,event_id,revision,work_id,attempt_no,observed_ms,details,PRIMARY KEY(p,source,event_id,revision));
    CREATE INDEX work_history ON observation(p,work_id,attempt_no);
    CREATE TABLE token_line(p,source,event_id,revision,ordinal,model,stage,input_tokens,output_tokens,PRIMARY KEY(p,source,event_id,revision,ordinal));
    CREATE INDEX attempt_effects ON effect(p,work_id,attempt_no);`);
  const { sql: text, params } = (
    reader as unknown as {
      dialect: { sqlToQuery(q: SQL): { sql: string; params: unknown[] } };
    }
  ).dialect.sqlToQuery(launchesQuery(0));
  const plan = db
    .query<{ detail: string }, never[]>(`EXPLAIN QUERY PLAN ${text}`)
    .all(...(params as never[]))
    .map(({ detail }) => detail);
  const tokenSearches = plan.filter((step) => / t(?: |$)/.test(step));
  expect(tokenSearches.length).toBeGreaterThan(0);
  for (const step of tokenSearches)
    expect(step).toContain("p=? AND source=? AND event_id=? AND revision=?");
  // Pieces follow record order, so none sorts the whole window to find its start.
  expect(plan[0]).toContain("rowid>?");
});

test("slot time per launch looks only at the reports around it", () => {
  const nowMs = 30 * DAY;
  const spans = Array.from({ length: 5_000 }, (_, index) => ({
    boot: "boot",
    start: nowMs - DAY + index * 17_000,
    end: nowMs - DAY + (index + 1) * 17_000,
    slots: 4,
    busy: 1,
  }));
  let looked = 0;
  const watched = new Proxy(spans, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) looked += 1;
      return Reflect.get(target, key, receiver);
    },
  });
  const launches: Launch[] = Array.from({ length: 200 }, (_, index) => ({
    hostId: "host",
    boot: "boot",
    model: "model",
    kind: "pickup",
    result: "completed",
    startMs: nowMs - DAY / 2 + index * MINUTE,
    endMs: nowMs - DAY / 2 + index * MINUTE + 2 * MINUTE,
    tokens: undefined,
  }));
  const period = periodOf(launches, watched, nowMs - DAY, nowMs);
  expect(period.launches).toBe(200);
  // Walking from the first report cost about 200 × 2,500 looks.
  expect(looked).toBeLessThan(200 * 100);
});

test("a later read takes only the host reports added since, and its figures match a whole read", async () => {
  await using setup = await attemptOnHub();
  const { hub, enrollment, scratch } = setup;
  const nowMs = scratch.clock.now();
  using db = new Database(hub.config.databasePath, { readwrite: true });
  db.run("UPDATE event_record SET occurred_ms=? WHERE family='enrollment'", [
    nowMs - 8 * DAY,
  ]);
  const record = db.prepare(`INSERT INTO observation
    (p, source, event_id, revision, binding, observed_ms, coverage, details)
    VALUES (?, 'host-status', ?, ?, ?, ?, 'complete', ?)`);
  let revision = 0;
  let seed = 7;
  const random = () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed / 2_147_483_648;
  };
  const put = (atMs: number, boot = enrollment.incarnation) =>
    record.run(
      `host:${enrollment.hostId}`,
      boot,
      ++revision,
      boot,
      Math.round(atMs),
      JSON.stringify({
        payload: {
          totalSlots: 3 + Math.floor(random() * 3),
          activeAttempts: Math.floor(random() * 4),
          availableSlots: 1,
        },
      }),
    );
  // A week and a day of reports, two minutes apart, with gaps.
  for (let at = nowMs - 8 * DAY; at < nowMs - HOUR; at += 2 * MINUTE)
    if (random() > 0.01) put(at);
  const reader = drizzle(new Database(hub.config.databasePath));
  const kept = counted(reader);
  const warm = accountUseOperations(kept.read);
  const whole = (atMs: number): AccountUse =>
    accountUseOperations(reader).accountUse(atMs);
  let atMs = nowMs - HOUR;
  expect(warm.accountUse(atMs)).toEqual(whole(atMs));
  const first = kept.rows.get("status") ?? 0;
  expect(first).toBeGreaterThan(4_000);
  // Reports keep coming, some across a restart, the window moving on.
  for (let step = 0; step < 12; step++) {
    const added = 1 + Math.floor(random() * 3);
    for (let n = 0; n < added; n++) {
      atMs += MINUTE + random() * 3 * MINUTE;
      put(atMs, step === 6 ? "restarted" : enrollment.incarnation);
    }
    kept.rows.set("status", 0);
    expect(warm.accountUse(atMs)).toEqual(whole(atMs));
    expect(kept.rows.get("status")).toBe(added);
  }
});

test("pages asking at once share one read, done in pieces with the loop free between them", async () => {
  const order: string[] = [];
  let started = 0;
  const use: AccountUse = {
    hosts: [],
    waitingForHost: 0,
    waitingForApproval: 0,
  };
  const hub = {
    ready: async () => true,
    async readAccountUse(): Promise<AccountUse> {
      started += 1;
      for (let piece = 1; piece <= 3; piece++) {
        order.push(`piece ${piece}`);
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
      }
      return use;
    },
  };
  const access = {
    capabilities: ["health.read"],
    fleetScope: "all",
    repositories: [],
    visibleHostIds: [],
    grantRevision: 1,
    grantExpiresAtMs: 2 * DAY,
    scopeDigest: "digest",
  };
  const { "health.use": ask } = healthUseHandler({
    hub,
    viewers: { verifyAccess: () => ({ ok: true, value: access }) },
    repositories: [],
    now: () => DAY,
  } as unknown as Parameters<typeof healthUseHandler>[0]);
  const request = (id: string) =>
    ask({
      principal: { session: { access } },
      message: { id },
      signal: new AbortController().signal,
    } as unknown as Parameters<typeof ask>[0]);
  const asked = [request("one"), request("two")];
  setImmediate(() => order.push("other work"));
  const replies = await Promise.all(asked);
  expect(replies.map(({ status }) => status)).toEqual([200, 200]);
  expect(started).toBe(1);
  expect(order.indexOf("other work")).toBeGreaterThan(0);
  expect(order.indexOf("other work")).toBeLessThan(order.length - 1);
  await request("three");
  expect(started).toBe(1);
});

test("a page that leaves stops waiting while another page keeps the one shared read", async () => {
  let started = 0;
  let aborted = 0;
  const reading = Promise.withResolvers<AccountUse>();
  const access = {
    capabilities: ["health.read"],
    fleetScope: "all",
    repositories: [],
    visibleHostIds: [],
    grantRevision: 1,
    grantExpiresAtMs: 2 * DAY,
    scopeDigest: "digest",
  };
  const { "health.use": ask } = healthUseHandler({
    hub: {
      ready: async () => true,
      readAccountUse(
        _nowMs: number,
        signal?: AbortSignal,
      ): Promise<AccountUse> {
        started += 1;
        return new Promise((resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              aborted += 1;
              reject(signal.reason);
            },
            { once: true },
          );
          reading.promise.then(resolve, reject);
        });
      },
    },
    viewers: { verifyAccess: () => ({ ok: true, value: access }) },
    repositories: [],
    now: () => DAY,
  } as unknown as Parameters<typeof healthUseHandler>[0]);
  const request = (id: string, signal: AbortSignal) =>
    ask({
      principal: { session: { access } },
      message: { id },
      signal,
    } as unknown as Parameters<typeof ask>[0]);
  const gone = new AbortController();
  const kept = new AbortController();
  const first = request("one", gone.signal);
  const second = request("two", kept.signal);
  await new Promise<void>((resolve) => setImmediate(resolve));
  gone.abort(new Error("gone"));
  await expect(first).rejects.toThrow("gone");
  expect(started).toBe(1);
  expect(aborted).toBe(0);
  reading.resolve({ hosts: [], waitingForHost: 0, waitingForApproval: 0 });
  expect((await second).status).toBe(200);
  expect(aborted).toBe(0);
});

test("the shared read ends when its last page leaves, so the next page starts another", async () => {
  let started = 0;
  let aborted = 0;
  const access = {
    capabilities: ["health.read"],
    fleetScope: "all",
    repositories: [],
    visibleHostIds: [],
    grantRevision: 1,
    grantExpiresAtMs: 2 * DAY,
    scopeDigest: "digest",
  };
  const { "health.use": ask } = healthUseHandler({
    hub: {
      ready: async () => true,
      readAccountUse(
        _nowMs: number,
        signal?: AbortSignal,
      ): Promise<AccountUse> {
        started += 1;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () => {
              aborted += 1;
              reject(signal.reason);
            },
            { once: true },
          );
        });
      },
    },
    viewers: { verifyAccess: () => ({ ok: true, value: access }) },
    repositories: [],
    now: () => DAY,
  } as unknown as Parameters<typeof healthUseHandler>[0]);
  const request = (id: string, signal: AbortSignal) =>
    ask({
      principal: { session: { access } },
      message: { id },
      signal,
    } as unknown as Parameters<typeof ask>[0]);
  const one = new AbortController();
  const two = new AbortController();
  const first = request("one", one.signal);
  const second = request("two", two.signal);
  await new Promise<void>((resolve) => setImmediate(resolve));
  one.abort(new Error("one"));
  await expect(first).rejects.toThrow("one");
  expect(aborted).toBe(0);
  two.abort(new Error("two"));
  await expect(second).rejects.toThrow("two");
  expect(aborted).toBe(1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const next = new AbortController();
  const third = request("three", next.signal);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(started).toBe(2);
  next.abort(new Error("three"));
  await expect(third).rejects.toThrow("three");
});

test("launches are read a bounded run of effect records at a time, matching or not", async () => {
  await using setup = await attemptOnHub();
  const { hub, lease, scratch } = setup;
  const nowMs = scratch.clock.now();
  const total = 2 * EFFECT_PIECE + 3;
  // The first records are reservations not consumed yet: no launch to count,
  // so the pieces that hold only them find nothing, and still stop at the bound.
  const reserved = EFFECT_PIECE + 400;
  {
    using db = new Database(hub.config.databasePath, { readwrite: true });
    const insert =
      db.prepare(`INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
      VALUES ('work',?,?,?,?,'launch','{}','digest',?,?,?,?)`);
    db.transaction(() => {
      for (let index = 0; index < total; index++)
        insert.run(
          `launch-${index}`,
          lease.workId,
          lease.attempt,
          index < reserved ? null : index.toString(16).padStart(32, "0"),
          nowMs + HOUR,
          index < reserved ? "reserved" : "settled",
          JSON.stringify({
            startedAtMs: nowMs - DAY + index * 10_000,
            appliedProof: { exitedAtMs: nowMs - DAY + index * 10_000 + 30_000 },
          }),
          index < reserved ? null : nowMs - DAY + index * 10_000,
        );
    })();
  }
  const reader = drizzle(new Database(hub.config.databasePath));
  const effects = counted(reader);
  const pieces = accountUseOperations(effects.read).accountUsePieces(nowMs);
  let count = 1;
  let piece = pieces.next();
  for (; !piece.done; piece = pieces.next()) count += 1;
  // Three runs of effect records, launch grouping, host launch passes, and waiting work.
  expect(count).toBe(8);
  expect(
    piece.value.hosts.reduce((sum, { week }) => sum + week.launches, 0),
  ).toBe(total - reserved);
});

test("a read that let other work run gives nothing to a viewer whose grant ended meanwhile", async () => {
  let checks = 0;
  const access = {
    capabilities: ["health.read"],
    fleetScope: "all",
    repositories: [],
    visibleHostIds: [],
    grantRevision: 1,
    grantExpiresAtMs: 2 * DAY,
    scopeDigest: "digest",
  };
  const { "health.use": ask } = healthUseHandler({
    hub: {
      ready: async () => true,
      async readAccountUse(): Promise<AccountUse> {
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        return { hosts: [], waitingForHost: 0, waitingForApproval: 0 };
      },
    },
    viewers: {
      verifyAccess: () =>
        ++checks === 1
          ? { ok: true, value: access }
          : { ok: false, code: "unauthorized", reason: "grant ended" },
    },
    repositories: [],
    now: () => DAY,
  } as unknown as Parameters<typeof healthUseHandler>[0]);
  await expect(
    ask({
      principal: { session: { access } },
      message: { id: "one" },
      signal: new AbortController().signal,
    } as unknown as Parameters<typeof ask>[0]),
  ).rejects.toThrow();
  expect(checks).toBe(2);
});

test("a launch and a report that arrive during a read stay out of that read", async () => {
  await using setup = await attemptOnHub();
  const { hub, lease, enrollment, scratch } = setup;
  const nowMs = scratch.clock.now();
  using db = new Database(hub.config.databasePath, { readwrite: true });
  db.run(
    `INSERT INTO effect(p,reservation,work_id,attempt_no,effect_kind,target_body,digest,expires_ms,status,evidence)
    VALUES ('work','during-read',?,?,'launch','{}','digest',?,'reserved','{}')`,
    [lease.workId, lease.attempt, nowMs + HOUR],
  );
  const reader = drizzle(new Database(hub.config.databasePath));
  const pieces = accountUseOperations(reader).accountUsePieces(nowMs);
  let step = pieces.next();
  expect(step.done).toBe(false);
  // The read yields after the launches; now the reservation is consumed and a
  // status report arrives.
  db.run(
    `UPDATE effect SET status='running',invocation=?,consumed_ms=?,evidence=?
    WHERE p='work' AND reservation='during-read'`,
    [
      "8".repeat(32),
      nowMs - MINUTE,
      JSON.stringify({ startedAtMs: nowMs - MINUTE }),
    ],
  );
  db.run(
    `INSERT INTO observation(p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,host_id,details)
    VALUES (?,'host-status',?,1,?,?,?,'complete',?,?)`,
    [
      `host:${enrollment.hostId}`,
      enrollment.incarnation,
      enrollment.incarnation,
      nowMs,
      nowMs,
      enrollment.hostId,
      JSON.stringify({
        payload: { totalSlots: 4, activeAttempts: 1, availableSlots: 3 },
      }),
    ],
  );
  while (!step.done) step = pieces.next();
  expect(step.value.hosts).toHaveLength(1);
  expect(step.value.hosts[0]).toMatchObject({
    busyNow: null,
    reportedAtMs: null,
    day: { launches: 0 },
    week: { launches: 0 },
  });
});

test("a retry that starts between launch pieces is not counted beside the attempt it replaces", async () => {
  await using setup = await attemptOnHub();
  const { hub, lease, enrollment, scratch } = setup;
  const nowMs = scratch.clock.now();
  const startMs = nowMs - 10 * MINUTE;
  using db = new Database(hub.config.databasePath, { readwrite: true });
  db.run(
    `INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
    VALUES ('work','first-launch',?,?,?,'launch','{}','digest',?,'running',?,?)`,
    [
      lease.workId,
      lease.attempt,
      "9".repeat(32),
      nowMs + HOUR,
      JSON.stringify({ startedAtMs: startMs }),
      startMs,
    ],
  );
  // Keep the first piece from reaching the end of the effect records.
  const filler = db.prepare(`INSERT INTO effect
    (p,reservation,work_id,attempt_no,effect_kind,target_body,digest,expires_ms,status,evidence)
    VALUES ('work',?,?,?,'git.push','{}','digest',?,'reserved','{}')`);
  db.transaction(() => {
    for (let index = 0; index < EFFECT_PIECE; index++)
      filler.run(`filler-${index}`, lease.workId, lease.attempt, nowMs + HOUR);
  })();
  const reader = drizzle(new Database(hub.config.databasePath));
  const pieces = accountUseOperations(reader).accountUsePieces(nowMs);
  let step = pieces.next();
  expect(step.done).toBe(false);
  // During the yield the old attempt ends and a retry launches.
  db.run(
    `UPDATE attempt SET terminal='failed' WHERE p='work' AND work_id=? AND attempt_no=?`,
    [lease.workId, lease.attempt],
  );
  db.run(
    `INSERT INTO attempt(p,work_id,attempt_no,host_id,boot,generation,lease_id,expires_ms,terminal,granted_ms)
    VALUES ('work',?,?,?,?,?,?,?,NULL,?)`,
    [
      lease.workId,
      lease.attempt + 1,
      enrollment.hostId,
      enrollment.incarnation,
      2,
      `retry-${lease.attempt}`,
      nowMs + HOUR,
      startMs + MINUTE,
    ],
  );
  db.run(
    `INSERT INTO effect(p,reservation,work_id,attempt_no,invocation,effect_kind,target_body,digest,expires_ms,status,evidence,consumed_ms)
    VALUES ('work','retry-launch',?,?,?,'launch','{}','digest',?,'running',?,?)`,
    [
      lease.workId,
      lease.attempt + 1,
      "a".repeat(32),
      nowMs + HOUR,
      JSON.stringify({ startedAtMs: startMs + MINUTE }),
      startMs + MINUTE,
    ],
  );
  while (!step.done) step = pieces.next();
  expect(step.value.hosts[0]).toMatchObject({
    day: { launches: 1 },
    week: { launches: 1 },
  });
});

test("one host's reports are read in bounded pieces", async () => {
  await using setup = await attemptOnHub();
  const { hub, enrollment, scratch } = setup;
  const nowMs = scratch.clock.now();
  const total = 2 * STATUS_PIECE + 300;
  {
    using db = new Database(hub.config.databasePath, { readwrite: true });
    const insert = db.prepare(`INSERT INTO observation
      (p,source,event_id,revision,binding,occurred_ms,observed_ms,coverage,host_id,details)
      VALUES (?,'host-status',?,?,?,?,?,'complete',?,?)`);
    db.transaction(() => {
      for (let index = 0; index < total; index++) {
        const at = nowMs - 4 * DAY + index * MINUTE;
        insert.run(
          `host:${enrollment.hostId}`,
          enrollment.incarnation,
          index + 1,
          enrollment.incarnation,
          at,
          at,
          enrollment.hostId,
          JSON.stringify({
            payload: {
              totalSlots: 4,
              activeAttempts: 1,
              availableSlots: 3,
            },
          }),
        );
      }
    })();
  }
  const reader = drizzle(new Database(hub.config.databasePath));
  const raw = counted(reader);
  let statusRows = 0;
  let statusReads = 0;
  let pieceRows = 0;
  let maxPieceRows = 0;
  const text = (query: SQL) =>
    (
      reader as unknown as { dialect: { sqlToQuery(q: SQL): { sql: string } } }
    ).dialect.sqlToQuery(query).sql;
  const read = {
    all<T>(query: SQL): T[] {
      const found = raw.read.all<T>(query);
      if (
        text(query).includes("'host-status'") &&
        text(query).includes("AS sequence")
      ) {
        statusRows += found.length;
        statusReads += 1;
        pieceRows += found.length;
      }
      return found;
    },
    run: raw.read.run,
  } as Parameters<typeof accountUseOperations>[0];
  const pieces = accountUseOperations(read).accountUsePieces(nowMs);
  for (let step = pieces.next(); !step.done; step = pieces.next()) {
    maxPieceRows = Math.max(maxPieceRows, pieceRows);
    pieceRows = 0;
  }
  maxPieceRows = Math.max(maxPieceRows, pieceRows);
  expect(statusRows).toBe(total);
  expect(maxPieceRows).toBeLessThanOrEqual(STATUS_PIECE);
  expect(statusReads).toBeGreaterThanOrEqual(Math.ceil(total / STATUS_PIECE));
});
