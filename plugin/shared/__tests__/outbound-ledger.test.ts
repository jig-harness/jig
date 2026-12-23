import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDatabase, openDatabase } from "../records/db.ts";
import { BUDGET_MIGRATIONS } from "../outbound/schema.ts";
import { currentMs } from "../time.ts";
import {
  ledgerReport,
  reconcileCall,
  recordCall,
  callerForChild,
  withCaller,
  withLedgerPath,
  operationName,
} from "../outbound/ledger.ts";
import { sqliteBudgetStore, budgetGovernor } from "../outbound/budget.ts";
const roots: string[] = [];
const paths: string[] = [];
function path(): string {
  const root = mkdtempSync(join(tmpdir(), "jig-ledger-"));
  roots.push(root);
  const p = join(root, "budget.sqlite");
  paths.push(p);
  return p;
}
afterEach(() => {
  for (const p of paths.splice(0)) closeDatabase(p);
  for (const p of roots.splice(0)) rmSync(p, { recursive: true, force: true });
});
const hour = 3_600_000;
test("hourly totals preserve operation, credential, caller, costs and failures alongside existing budget", async () => {
  const p = path();
  const at = 200 * hour + 100;
  const governor = budgetGovernor(sqliteBudgetStore(p), { clock: () => at });
  governor.observe("linear:key", {
    complexity: {
      limit: 3000000,
      remaining: 2999900,
      resetAt: at + hour,
      refillMs: hour,
    },
  });
  await withLedgerPath(p, () =>
    withCaller("tick:one", async () => {
      recordCall({
        system: "linear",
        credential: "linear:key",
        operation: "ReadItems",
        unit: "points",
        cost: 40,
        durationMs: 5,
        at,
      });
      await Promise.resolve();
      recordCall({
        system: "linear",
        credential: "linear:key",
        operation: "ReadItems",
        unit: "points",
        cost: 60,
        durationMs: 7,
        failure: "server-fault",
        at: at + 1,
      });
    }),
  );
  const report = ledgerReport({ path: p, since: at - hour, until: at + 2 });
  expect(report.rows).toHaveLength(1);
  expect(report.rows[0]).toMatchObject({
    caller: "tick:one",
    requests: 2,
    cost: 100,
    durationMs: 12,
    failures: { "server-fault": 1 },
  });
  expect(report.balances[0]?.record.complexity.remaining).toBe(2999900);
});
test("retention prunes old totals and a broken ledger never interrupts a call", () => {
  const p = path();
  const at = 200 * hour;
  recordCall({
    system: "linear",
    credential: "key",
    operation: "Old",
    cost: 1,
    durationMs: 1,
    at: at - 8 * 24 * hour,
    path: p,
  });
  recordCall({
    system: "linear",
    credential: "key",
    operation: "Now",
    cost: null,
    durationMs: 1,
    at,
    path: p,
  });
  expect(
    ledgerReport({ path: p, since: 0, until: at + 1 }).rows.map(
      (r) => r.operation,
    ),
  ).toEqual(["Now"]);
  expect(() =>
    recordCall({
      system: "linear",
      credential: "key",
      operation: "Read",
      cost: 1,
      durationMs: 1,
      path: join(p, "cannot-open"),
    }),
  ).not.toThrow();
});
test("concurrent caller contexts stay separate and operation names omit query contents", async () => {
  const p = path();
  const at = Date.now();
  await withLedgerPath(p, () =>
    Promise.all(
      ["tick:a", "pass:drive:b"].map((caller) =>
        withCaller(caller, async () => {
          await Promise.resolve();
          recordCall({
            system: "github",
            credential: "key",
            operation: "Read",
            cost: null,
            durationMs: 1,
            at,
          });
        }),
      ),
    ),
  );
  expect(
    ledgerReport({ path: p, since: at - hour })
      .rows.map((r) => r.caller)
      .sort(),
  ).toEqual(["pass:drive:b", "tick:a"]);
  expect(
    operationName("query ReadItems($id: ID!) { issue(id:$id) { id } }"),
  ).toBe("ReadItems");
  expect(operationName("{ viewer { secret } }")).toMatch(
    /^query:viewer-[a-f0-9]+$/,
  );
});

test("a child inherits its enclosing caller", () => {
  expect(withCaller("tick:preflight", callerForChild)).toBe("tick:preflight");
});

test("a locked ledger discards accounting without delaying the outbound caller", () => {
  const p = path();
  recordCall({
    path: p,
    system: "github",
    credential: "key",
    operation: "First",
    cost: 1,
    durationMs: 1,
  });
  closeDatabase(p);
  const lock = new Database(p);
  try {
    lock.exec("BEGIN IMMEDIATE");
    const began = performance.now();
    recordCall({
      path: p,
      system: "github",
      credential: "key",
      operation: "Blocked",
      cost: 1,
      durationMs: 1,
    });
    expect(performance.now() - began).toBeLessThan(1_000);
  } finally {
    lock.exec("ROLLBACK");
    lock.close();
  }
});

test("a row keeps the quota owner and the window it spent, and an earlier row reads with neither", () => {
  const p = path();
  const at = 300 * hour;
  recordCall({
    path: p,
    system: "github",
    credential: "github:token",
    owner: "github:owner",
    window: "complexity",
    operation: "pr view",
    cost: 1,
    estimated: true,
    durationMs: 1,
    at,
  });
  // A copy that knows only the row's twelve columns still writes them.
  const opened = openDatabase({ path: p, migrations: BUDGET_MIGRATIONS });
  if (!opened.ok) throw new Error(opened.failure.reason);
  opened.value
    .query(
      "INSERT OR REPLACE INTO outbound_cost VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
    )
    .run(
      at,
      "github",
      "github:other",
      "pr list",
      "skill:x",
      "requests",
      1,
      1,
      0,
      1,
      1,
      "{}",
    );
  opened.value
    .query(
      "INSERT INTO github_owner (credential, host, owner, verified, login, checked_at, retry_at) VALUES (?,?,?,?,?,?,?)",
    )
    .run(
      "github:other",
      "github.com",
      "github:owner",
      1,
      "octo",
      at,
      at + hour,
    );
  const rows = ledgerReport({ path: p, since: at - hour, until: at + 1 }).rows;
  expect(rows.find((r) => r.operation === "pr view")).toMatchObject({
    owner: "github:owner",
    window: "complexity",
  });
  // An earlier row names no window; its owner is the one the machine knows.
  expect(rows.find((r) => r.operation === "pr list")).toMatchObject({
    owner: "github:owner",
    window: null,
  });
});

test("a database an earlier copy created reads without the quota tables", () => {
  const p = path();
  const at = 300 * hour;
  const opened = openDatabase({
    path: p,
    migrations: BUDGET_MIGRATIONS.slice(0, 2),
  });
  if (!opened.ok) throw new Error(opened.failure.reason);
  opened.value
    .query("INSERT INTO outbound_cost VALUES (?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(
      at,
      "github",
      "github:old",
      "pr view",
      "skill:x",
      "requests",
      1,
      1,
      0,
      1,
      1,
      "{}",
    );
  closeDatabase(p);
  const rows = ledgerReport({ path: p, since: at - hour, until: at + 1 }).rows;
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ owner: null, window: null, requests: 1 });
});

test("skips hourly retention DELETE sweeps on repeated calls in the same hour and prunes when cutoff advances", () => {
  const p = path();
  const bucket = 10 * hour;
  const t0 = bucket + 1000;
  recordCall({
    path: p,
    at: t0,
    system: "github",
    credential: "github:a",
    operation: "pr view",
    caller: "skill:test",
    requests: 1,
    cost: 1,
    durationMs: 1,
    owner: "github:o",
    window: "requests",
    notModified: 1,
    repository: "org/repo",
  });
  const opened = openDatabase({ path: p, migrations: BUDGET_MIGRATIONS });
  if (!opened.ok) throw new Error(opened.failure.reason);
  const db = opened.value;
  const deletes: string[] = [];
  const rawQuery = db.query.bind(db);
  db.query = ((sql: string) => {
    if (sql.startsWith("DELETE FROM outbound_cost")) deletes.push(sql);
    return rawQuery(sql);
  }) as typeof db.query;
  try {
    // Second call in the same hour skips all 4 retention DELETE sweeps.
    recordCall({
      path: p,
      at: t0 + 1000,
      system: "github",
      credential: "github:a",
      operation: "pr view",
      caller: "skill:test",
      requests: 1,
      cost: 1,
      durationMs: 1,
      owner: "github:o",
      window: "requests",
      notModified: 1,
      repository: "org/repo",
    });
    expect(deletes).toEqual([]);

    // Advancing past the 7-day retention window triggers all 4 DELETE sweeps and prunes bucket rows.
    const tLater = t0 + 200 * hour;
    recordCall({
      path: p,
      at: tLater,
      system: "github",
      credential: "github:a",
      operation: "pr view",
      caller: "skill:test",
      requests: 1,
      cost: 1,
      durationMs: 1,
      owner: "github:o",
      window: "requests",
      notModified: 1,
      repository: "org/repo",
    });
    expect(deletes).toHaveLength(4);
    for (const table of [
      "outbound_cost",
      "outbound_cost_quota",
      "outbound_cost_not_modified",
      "outbound_cost_repository",
    ]) {
      const count = rawQuery(
        `SELECT COUNT(*) AS n FROM ${table} WHERE hour = ?`,
      ).get(bucket) as { n: number };
      expect(count.n).toBe(0);
    }
  } finally {
    db.query = rawQuery;
  }
});

test("reconcileCall corrects an unknown-cost row and repository breakdown idempotently, writes when its initial row is gone, and skips expired hours against the current clock", () => {
  const p = path();
  const at = currentMs() - 123;
  const base = {
    path: p,
    at,
    system: "model-provider:example",
    credential: "model-provider:example:abc",
    operation: "Procedure",
    caller: "procedure",
    unit: "micro-dollars",
    repository: "Example-Org/Alpha",
    durationMs: 500,
  };
  recordCall({
    ...base,
    requests: 1,
    cost: null,
    unknownCost: true,
    estimated: false,
    once: "pass:first",
  });
  expect(
    reconcileCall({
      ...base,
      requests: 1,
      cost: 12_000,
      unknownCost: false,
      estimated: true,
      initialOnce: "pass:first",
      reconcileOnce: "pass-reconcile:first",
    }),
  ).toBe(true);
  // Second correction with the same key is a no-op.
  expect(
    reconcileCall({
      ...base,
      requests: 1,
      cost: 99_000,
      unknownCost: false,
      estimated: true,
      initialOnce: "pass:first",
      reconcileOnce: "pass-reconcile:first",
    }),
  ).toBe(true);
  // Missing initial write within retention writes the full record once.
  expect(
    reconcileCall({
      ...base,
      requests: 1,
      cost: 8_000,
      unknownCost: false,
      estimated: true,
      initialOnce: "pass:second",
      reconcileOnce: "pass-reconcile:second",
    }),
  ).toBe(true);
  expect(
    reconcileCall({
      ...base,
      requests: 1,
      cost: 8_000,
      unknownCost: false,
      estimated: true,
      initialOnce: "pass:second",
      reconcileOnce: "pass-reconcile:second",
    }),
  ).toBe(true);
  // A claimed initial record whose row has gone is written whole rather than
  // returning success with the verified cost unrecorded.
  const gone = { ...base, caller: "procedure-gone" };
  recordCall({
    ...gone,
    requests: 1,
    cost: null,
    unknownCost: true,
    estimated: false,
    once: "pass:gone",
  });
  const opened = openDatabase({ path: p, migrations: BUDGET_MIGRATIONS });
  if (!opened.ok) throw new Error(opened.failure.reason);
  opened.value
    .query("DELETE FROM outbound_cost WHERE caller = 'procedure-gone'")
    .run();
  expect(
    reconcileCall({
      ...gone,
      requests: 1,
      cost: 7_000,
      unknownCost: false,
      estimated: true,
      initialOnce: "pass:gone",
      reconcileOnce: "pass-reconcile:gone",
    }),
  ).toBe(true);
  // Missing initial write past retention is skipped without resurrecting old hours.
  expect(
    reconcileCall({
      ...base,
      at: at - 10 * 24 * hour,
      requests: 1,
      cost: 5_000,
      unknownCost: false,
      estimated: true,
      initialOnce: "pass:expired",
      reconcileOnce: "pass-reconcile:expired",
    }),
  ).toBe(true);
  const report = ledgerReport({
    path: p,
    since: at - hour,
    until: at + hour,
  });
  expect(report.rows.slice(0, 2)).toMatchObject([
    {
      requests: 2,
      cost: 20_000,
      unknownCost: 0,
      estimated: 2,
      repositories: [
        {
          repository: "example-org/alpha",
          requests: 2,
          cost: 20_000,
          unknownCost: 0,
        },
      ],
    },
    {
      caller: "procedure-gone",
      requests: 1,
      cost: 7_000,
      unknownCost: 0,
      estimated: 1,
      // The repository row outlived its aggregate and is corrected, not added to.
      repositories: [
        {
          repository: "example-org/alpha",
          requests: 1,
          cost: 7_000,
          unknownCost: 0,
        },
      ],
    },
  ]);
});

test("reconcileCall rejects a mismatched hour as retryable and leaves both hours untouched until retried at the original hour", () => {
  const p = path();
  const at = Math.floor(currentMs() / hour) * hour - hour + 60_000;
  const earlier = at - 2 * hour;
  const base = {
    path: p,
    system: "model-provider:example",
    credential: "model-provider:example:abc",
    operation: "Procedure",
    caller: "procedure",
    unit: "micro-dollars",
    repository: "example-org/alpha",
    durationMs: 500,
    requests: 1,
    cost: null,
    unknownCost: true,
    estimated: false,
  };
  recordCall({ ...base, at: earlier, once: "pass:earlier" });
  recordCall({ ...base, at, once: "pass:other" });
  expect(
    reconcileCall({
      ...base,
      at,
      cost: 3_000,
      unknownCost: false,
      estimated: true,
      initialOnce: "pass:earlier",
      reconcileOnce: "pass-reconcile:earlier",
    }),
  ).toBe(false);
  expect(
    ledgerReport({ path: p, since: earlier - hour, until: at + hour }).rows,
  ).toMatchObject([
    {
      hour: Math.floor(earlier / hour) * hour,
      requests: 1,
      cost: 0,
      unknownCost: 1,
      estimated: 0,
      repositories: [
        {
          repository: "example-org/alpha",
          requests: 1,
          cost: 0,
          unknownCost: 1,
        },
      ],
    },
    {
      hour: Math.floor(at / hour) * hour,
      requests: 1,
      cost: 0,
      unknownCost: 1,
      estimated: 0,
      repositories: [
        {
          repository: "example-org/alpha",
          requests: 1,
          cost: 0,
          unknownCost: 1,
        },
      ],
    },
  ]);
  expect(
    reconcileCall({
      ...base,
      at: earlier,
      cost: 3_000,
      unknownCost: false,
      estimated: true,
      initialOnce: "pass:earlier",
      reconcileOnce: "pass-reconcile:earlier",
    }),
  ).toBe(true);
  expect(
    ledgerReport({ path: p, since: earlier - hour, until: at + hour }).rows,
  ).toMatchObject([
    {
      hour: Math.floor(earlier / hour) * hour,
      requests: 1,
      cost: 3_000,
      unknownCost: 0,
      estimated: 1,
      repositories: [
        {
          repository: "example-org/alpha",
          requests: 1,
          cost: 3_000,
          unknownCost: 0,
        },
      ],
    },
    {
      hour: Math.floor(at / hour) * hour,
      requests: 1,
      cost: 0,
      unknownCost: 1,
      estimated: 0,
      repositories: [
        {
          repository: "example-org/alpha",
          requests: 1,
          cost: 0,
          unknownCost: 1,
        },
      ],
    },
  ]);
});

test("reconcileCall rejects same-hour operation, repository, and unprovable historical ownership mismatches", () => {
  const p = path();
  const at = Math.floor(currentMs() / hour) * hour - hour + 60_000;
  const base = {
    path: p,
    at,
    system: "model-provider:example",
    credential: "model-provider:example:abc",
    caller: "procedure",
    unit: "micro-dollars",
    durationMs: 500,
    requests: 1,
    cost: null,
    unknownCost: true,
    estimated: false,
  };
  recordCall({
    ...base,
    operation: "OpA",
    repository: "example-org/alpha",
    once: "pass:a",
  });
  recordCall({
    ...base,
    operation: "OpB",
    repository: "example-org/alpha",
    once: "pass:b",
  });
  // Wrong operation in the same hour must not clear OpB or claim reconcileOnce.
  expect(
    reconcileCall({
      ...base,
      operation: "OpB",
      repository: "example-org/alpha",
      cost: 3_000,
      unknownCost: false,
      estimated: true,
      initialOnce: "pass:a",
      reconcileOnce: "pass-reconcile:a",
    }),
  ).toBe(false);
  expect(
    ledgerReport({ path: p, since: at - hour, until: at + hour }).rows,
  ).toMatchObject([
    {
      operation: "OpA",
      requests: 1,
      cost: 0,
      unknownCost: 1,
      estimated: 0,
      repositories: [
        {
          repository: "example-org/alpha",
          requests: 1,
          cost: 0,
          unknownCost: 1,
        },
      ],
    },
    {
      operation: "OpB",
      requests: 1,
      cost: 0,
      unknownCost: 1,
      estimated: 0,
      repositories: [
        {
          repository: "example-org/alpha",
          requests: 1,
          cost: 0,
          unknownCost: 1,
        },
      ],
    },
  ]);
  // Retrying with the original operation succeeds and leaves OpB unknown.
  expect(
    reconcileCall({
      ...base,
      operation: "OpA",
      repository: "example-org/alpha",
      cost: 3_000,
      unknownCost: false,
      estimated: true,
      initialOnce: "pass:a",
      reconcileOnce: "pass-reconcile:a",
    }),
  ).toBe(true);
  expect(
    ledgerReport({ path: p, since: at - hour, until: at + hour }).rows,
  ).toMatchObject([
    {
      operation: "OpA",
      requests: 1,
      cost: 3_000,
      unknownCost: 0,
      estimated: 1,
      repositories: [
        {
          repository: "example-org/alpha",
          requests: 1,
          cost: 3_000,
          unknownCost: 0,
        },
      ],
    },
    {
      operation: "OpB",
      requests: 1,
      cost: 0,
      unknownCost: 1,
      estimated: 0,
      repositories: [
        {
          repository: "example-org/alpha",
          requests: 1,
          cost: 0,
          unknownCost: 1,
        },
      ],
    },
  ]);
  // Wrong repository on the same aggregate row must not clear the other repo.
  recordCall({
    ...base,
    operation: "OpRepo",
    repository: "example-org/alpha",
    once: "pass:repo-a",
  });
  recordCall({
    ...base,
    operation: "OpRepo",
    repository: "example-org/beta",
    once: "pass:repo-b",
  });
  expect(
    reconcileCall({
      ...base,
      operation: "OpRepo",
      repository: "example-org/beta",
      cost: 4_000,
      unknownCost: false,
      estimated: true,
      initialOnce: "pass:repo-a",
      reconcileOnce: "pass-reconcile:repo-a",
    }),
  ).toBe(false);
  expect(
    ledgerReport({ path: p, since: at - hour, until: at + hour }).rows.find(
      (r) => r.operation === "OpRepo",
    ),
  ).toMatchObject({
    requests: 2,
    cost: 0,
    unknownCost: 2,
    repositories: [
      { repository: "example-org/alpha", requests: 1, cost: 0, unknownCost: 1 },
      { repository: "example-org/beta", requests: 1, cost: 0, unknownCost: 1 },
    ],
  });
  expect(
    reconcileCall({
      ...base,
      operation: "OpRepo",
      repository: "example-org/alpha",
      cost: 4_000,
      unknownCost: false,
      estimated: true,
      initialOnce: "pass:repo-a",
      reconcileOnce: "pass-reconcile:repo-a",
    }),
  ).toBe(true);
  expect(
    ledgerReport({ path: p, since: at - hour, until: at + hour }).rows.find(
      (r) => r.operation === "OpRepo",
    ),
  ).toMatchObject({
    requests: 2,
    cost: 4_000,
    unknownCost: 1,
    repositories: [
      {
        repository: "example-org/alpha",
        requests: 1,
        cost: 4_000,
        unknownCost: 0,
      },
      { repository: "example-org/beta", requests: 1, cost: 0, unknownCost: 1 },
    ],
  });
  // Unprovable historical row (once key present, no ownership row and no provider_pass) is rejected.
  const opened = openDatabase({ path: p, migrations: BUDGET_MIGRATIONS });
  if (!opened.ok) throw new Error(opened.failure.reason);
  opened.value
    .query("DELETE FROM outbound_cost_once_row WHERE key = ?")
    .run("pass:b");
  expect(
    reconcileCall({
      ...base,
      operation: "OpB",
      repository: "example-org/alpha",
      cost: 2_000,
      unknownCost: false,
      estimated: true,
      initialOnce: "pass:b",
      reconcileOnce: "pass-reconcile:b",
    }),
  ).toBe(false);
  expect(
    ledgerReport({ path: p, since: at - hour, until: at + hour }).rows.find(
      (r) => r.operation === "OpB",
    ),
  ).toMatchObject({
    requests: 1,
    cost: 0,
    unknownCost: 1,
    estimated: 0,
  });
});

test("reconcileCall's retention cutoff follows the current clock, not an idle database's newest row", () => {
  const p = path();
  const at = currentMs() - 9 * 24 * hour;
  const base = {
    path: p,
    at,
    system: "model-provider:example",
    credential: "model-provider:example:abc",
    operation: "Procedure",
    caller: "procedure",
    unit: "micro-dollars",
    durationMs: 500,
  };
  recordCall({
    ...base,
    requests: 1,
    cost: null,
    unknownCost: true,
    estimated: false,
    once: "pass:idle",
  });
  expect(
    reconcileCall({
      ...base,
      requests: 1,
      cost: 4_000,
      unknownCost: false,
      estimated: true,
      initialOnce: "pass:idle-missing",
      reconcileOnce: "pass-reconcile:idle-missing",
    }),
  ).toBe(true);
  expect(
    ledgerReport({ path: p, since: at - hour, until: at + hour }).rows,
  ).toMatchObject([{ requests: 1, cost: 0, unknownCost: 1 }]);
});
