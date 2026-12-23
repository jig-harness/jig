import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  budgetGovernor,
  memoryBudgetStore,
  TrackerRateLimited,
} from "../../outbound/budget.ts";
import { jiraAuthorization } from "../../../../packages/harness/src/shared/tracker/jira/credential.ts";
import {
  jiraBudgetKey,
  jiraBudgetKeys,
  jiraQuotaWindow,
} from "../../../../packages/harness/src/shared/tracker/jira/quota.ts";
import { httpTransport } from "../../../../packages/harness/src/shared/tracker/jira/transport.ts";

describe("Jira's hourly point quota", () => {
  const now = 1_000_000;

  it("pairs the hourly policy with its balance and ignores the burst window", () => {
    const headers = new Headers({
      "RateLimit-Policy":
        '"jira-burst-based";q=99;w=1, "tenant-app-quota";q=1200;w=3600',
      RateLimit: '"jira-burst-based";r=2;t=1, "tenant-app-quota";t=600;r=180',
    });
    expect(jiraQuotaWindow(headers, now)).toEqual({
      policy: "tenant-app-quota",
      window: { limit: 1200, remaining: 180, resetAt: now + 600_000 },
    });
  });

  it("records the allowance when a beta answer omits the remaining points", () => {
    const headers = new Headers({
      "Beta-RateLimit-Policy": '"global-app-quota";q=65000;w=3600',
      "Beta-RateLimit": '"global-app-quota";t=3200',
    });
    expect(jiraQuotaWindow(headers, now)).toEqual({
      policy: "global-app-quota",
      window: { limit: 65_000, remaining: null, resetAt: now + 3_200_000 },
    });
  });

  it("reads a quota refusal that reports a zero balance", () => {
    const headers = new Headers({
      "RateLimit-Policy": '"global-app-quota";q=65000;w=3600',
      RateLimit: '"global-app-quota";r=0;t=50',
    });
    expect(jiraQuotaWindow(headers, now)?.window.remaining).toBe(0);
  });

  it("does not turn a request burst ceiling into hourly points", () => {
    const headers = new Headers({ "X-RateLimit-Limit": "200" });
    expect(jiraQuotaWindow(headers, now)).toBeUndefined();
  });
});

describe("the Jira transport's budget record", () => {
  it("keeps later legacy app holds when an identity-specific record already exists", () => {
    const home = mkdtempSync(join(tmpdir(), "jira-legacy-quota-"));
    const quota = join(
      import.meta.dir,
      "../../../../packages/harness/src/shared/tracker/jira/quota.ts",
    );
    const budget = join(import.meta.dir, "../../../shared/outbound/budget.ts");
    const time = join(import.meta.dir, "../../../shared/time.ts");
    const script = `
      const { credentialKey, sqliteBudgetStore } = await import(${JSON.stringify(budget)});
      const { currentMs } = await import(${JSON.stringify(time)});
      const { admitJira, jiraBudgetKeys } = await import(${JSON.stringify(quota)});
      const store = sqliteBudgetStore();
      const base = currentMs() + 1000000;
      const record = (until) => ({
        requests: { limit: null, remaining: null, resetAt: null },
        complexity: { limit: null, remaining: null, resetAt: null },
        limitedUntil: until,
        why: null,
        observedAt: 0,
      });
      const legacy = credentialKey("jira", "app quota");
      const keys = jiraBudgetKeys("https://example.atlassian.net", "Bearer token");
      store.update(keys.app, () => record(base + 100));
      store.update(legacy, () => record(base + 200));
      admitJira(undefined, keys, false);
      const first = store.read(keys.app)?.limitedUntil;
      store.update(legacy, () => record(base + 400));
      admitJira(undefined, keys, false);
      console.log(JSON.stringify([
        (first ?? 0) - base,
        (store.read(keys.app)?.limitedUntil ?? 0) - base,
      ]));
    `;
    try {
      const run = Bun.spawnSync([process.execPath, "-e", script], {
        env: { ...process.env, HOME: home, USERPROFILE: home },
        stdout: "pipe",
        stderr: "pipe",
      });
      expectSpawnExit(run, 0, "later legacy quota holds are preserved");
      expect(JSON.parse(run.stdout.toString())).toEqual([200, 400]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("migrates a spent legacy global window into a new identity record", () => {
    const home = mkdtempSync(join(tmpdir(), "jira-legacy-window-"));
    const quota = join(
      import.meta.dir,
      "../../../../packages/harness/src/shared/tracker/jira/quota.ts",
    );
    const budget = join(import.meta.dir, "../../../shared/outbound/budget.ts");
    const time = join(import.meta.dir, "../../../shared/time.ts");
    const script = `
      const { credentialKey, sqliteBudgetStore } = await import(${JSON.stringify(budget)});
      const { currentMs } = await import(${JSON.stringify(time)});
      const { admitJira, jiraBudgetKeys } = await import(${JSON.stringify(quota)});
      const store = sqliteBudgetStore();
      const legacy = credentialKey("jira", "app quota");
      const keys = jiraBudgetKeys("https://example.atlassian.net", "Bearer token");
      const resetAt = currentMs() + 100000;
      store.update(legacy, () => ({
        requests: { limit: null, remaining: null, resetAt: null },
        complexity: { limit: 100, remaining: 0, resetAt },
        limitedUntil: null, why: null, observedAt: 0,
      }));
      admitJira(undefined, keys, false);
      const migrated = store.read(keys.app)?.complexity;
      console.log(JSON.stringify({
        limit: migrated?.limit,
        remaining: migrated?.remaining,
        preserved: migrated?.resetAt === resetAt,
        active: (migrated?.resetAt ?? 0) > currentMs(),
      }));
    `;
    try {
      const run = Bun.spawnSync([process.execPath, "-e", script], {
        env: { ...process.env, HOME: home, USERPROFILE: home },
        stdout: "pipe",
        stderr: "pipe",
      });
      expectSpawnExit(run, 0, "spent legacy global window is migrated");
      expect(JSON.parse(run.stdout.toString())).toEqual({
        limit: 100,
        remaining: 0,
        preserved: true,
        active: true,
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("does not migrate an expired legacy window and hold to a new identity", () => {
    const home = mkdtempSync(join(tmpdir(), "jira-legacy-expired-"));
    const quota = join(
      import.meta.dir,
      "../../../../packages/harness/src/shared/tracker/jira/quota.ts",
    );
    const budget = join(import.meta.dir, "../../../shared/outbound/budget.ts");
    const time = join(import.meta.dir, "../../../shared/time.ts");
    const script = `
      const { credentialKey, sqliteBudgetStore } = await import(${JSON.stringify(budget)});
      const { currentMs } = await import(${JSON.stringify(time)});
      const { admitJira, jiraBudgetKeys } = await import(${JSON.stringify(quota)});
      const store = sqliteBudgetStore();
      const legacy = credentialKey("jira", "app quota");
      const keys = jiraBudgetKeys("https://example.atlassian.net", "Bearer token");
      const now = currentMs();
      store.update(legacy, () => ({
        requests: { limit: null, remaining: null, resetAt: null },
        complexity: { limit: 100, remaining: 0, resetAt: now - 1000 },
        limitedUntil: now - 1000, why: null, observedAt: 0,
      }));
      admitJira(undefined, keys, false);
      console.log(JSON.stringify(store.read(keys.app) === null));
    `;
    try {
      const run = Bun.spawnSync([process.execPath, "-e", script], {
        env: { ...process.env, HOME: home, USERPROFILE: home },
        stdout: "pipe",
        stderr: "pipe",
      });
      expectSpawnExit(
        run,
        0,
        "expired legacy window and hold are not migrated",
      );
      expect(JSON.parse(run.stdout.toString())).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("migrates an active legacy hold without its expired window", () => {
    const home = mkdtempSync(join(tmpdir(), "jira-legacy-hold-"));
    const quota = join(
      import.meta.dir,
      "../../../../packages/harness/src/shared/tracker/jira/quota.ts",
    );
    const budget = join(import.meta.dir, "../../../shared/outbound/budget.ts");
    const time = join(import.meta.dir, "../../../shared/time.ts");
    const script = `
      const { credentialKey, sqliteBudgetStore } = await import(${JSON.stringify(budget)});
      const { currentMs } = await import(${JSON.stringify(time)});
      const { admitJira, jiraBudgetKeys } = await import(${JSON.stringify(quota)});
      const store = sqliteBudgetStore();
      const legacy = credentialKey("jira", "app quota");
      const keys = jiraBudgetKeys("https://example.atlassian.net", "Bearer token");
      const now = currentMs();
      const until = now + 100000;
      store.update(legacy, () => ({
        requests: { limit: null, remaining: null, resetAt: null },
        complexity: { limit: 100, remaining: 0, resetAt: now - 1000 },
        limitedUntil: until, why: "legacy hold", observedAt: 0,
      }));
      admitJira(undefined, keys, false);
      const migrated = store.read(keys.app);
      console.log(JSON.stringify(migrated === null
        ? null
        : {
            limit: migrated.complexity.limit,
            remaining: migrated.complexity.remaining,
            resetAt: migrated.complexity.resetAt,
            hold: migrated.limitedUntil === until,
            why: migrated.why,
          }));
    `;
    try {
      const run = Bun.spawnSync([process.execPath, "-e", script], {
        env: { ...process.env, HOME: home, USERPROFILE: home },
        stdout: "pipe",
        stderr: "pipe",
      });
      expectSpawnExit(run, 0, "an active legacy hold is migrated alone");
      expect(JSON.parse(run.stdout.toString())).toEqual({
        limit: null,
        remaining: null,
        resetAt: null,
        hold: true,
        why: "legacy hold",
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("enforces the legacy app hold even after the site reports a tenant quota", () => {
    const result = runLegacyScenario(`
      const until = now + 120000;
      store.update(legacy, () => ({ ...record(), limitedUntil: until, why: "legacy hold" }));
      store.update(keys.credential, () => record({ ...window(50, until), answeredAt: now }));
      let refusedUntil = null;
      try {
        admitJira(governor, keys, false);
      } catch (error) {
        if (!(error instanceof TrackerRateLimited)) throw error;
        refusedUntil = error.resetAt;
      }
      console.log(JSON.stringify({
        refused: refusedUntil === until,
        tenantRemaining: store.read(keys.credential)?.complexity.remaining,
      }));
    `);
    expect(result).toEqual({ refused: true, tenantRemaining: 50 });
  });

  it("checks the legacy hold in the supplied governor's store", () => {
    const result = runLegacyScenario(`
      const customStore = memoryBudgetStore();
      const customGovernor = budgetGovernor(customStore);
      const until = now + 120000;
      store.update(keys.credential, () => record({ ...window(50, until), answeredAt: now }));
      customStore.update(keys.credential, () => record(window(50, until)));
      customStore.update(legacy, () => ({ ...record(), limitedUntil: until, why: "legacy hold" }));
      let refusedUntil = null;
      try {
        admitJira(customGovernor, keys, false);
      } catch (error) {
        if (!(error instanceof TrackerRateLimited)) throw error;
        refusedUntil = error.resetAt;
      }
      console.log(JSON.stringify({
        refused: refusedUntil === until,
        tenantRemaining: customStore.read(keys.credential)?.complexity.remaining,
      }));
    `);
    expect(result).toEqual({ refused: true, tenantRemaining: 50 });
  });

  it("keeps the later reset when both app windows have the same balance", () => {
    const result = runLegacyScenario(`
      store.update(keys.app, () => record(window(0, now + 60000)));
      store.update(legacy, () => record(window(0, now + 120000)));
      admitJira(undefined, keys, false);
      console.log(JSON.stringify(store.read(keys.app)?.complexity.resetAt - now));
    `);
    expect(result).toBe(120_000);
  });

  it("keeps identity reservations when migrating a tighter legacy balance", () => {
    const result = runLegacyScenario(`
      const pending = [now - 1000, now - 500];
      const overflow = { count: 2, at: now - 1500 };
      store.update(keys.app, () => record({
        ...window(30, now + 60000), pending, overflow,
      }));
      store.update(legacy, () => record({
        ...window(10, now + 120000), balanceSentAt: now, pending: [now - 250], overflow: { count: 1, at: now - 500 },
      }));
      admitJira(undefined, keys, false);
      const migrated = store.read(keys.app)?.complexity;
      console.log(JSON.stringify({
        remaining: migrated?.remaining,
        pendingKept: JSON.stringify(migrated?.pending) === JSON.stringify(pending),
        overflowKept: JSON.stringify(migrated?.overflow) === JSON.stringify(overflow),
      }));
    `);
    expect(result).toEqual({
      remaining: 10,
      pendingKept: true,
      overflowKept: true,
    });
  });

  it("enforces the legacy app hold for a tenant site whose credential names no identity", () => {
    const result = runLegacyScenario(`
      const anonymous = jiraBudgetKeys("https://example.atlassian.net", "Bearer token", null);
      const until = now + 120000;
      store.update(legacy, () => ({ ...record(), limitedUntil: until, why: "legacy hold" }));
      store.update(anonymous.credential, () => record({ ...window(50, until), answeredAt: now }));
      let refusedUntil = null;
      try {
        admitJira(governor, anonymous, false);
      } catch (error) {
        if (!(error instanceof TrackerRateLimited)) throw error;
        refusedUntil = error.resetAt;
      }
      console.log(JSON.stringify({
        sameKey: anonymous.app === legacy,
        refused: refusedUntil === until,
        tenantRemaining: store.read(anonymous.credential)?.complexity.remaining,
      }));
    `);
    expect(result).toEqual({
      sameKey: true,
      refused: true,
      tenantRemaining: 50,
    });
  });

  it("takes identity reservations made after the legacy reading from its balance", () => {
    const result = runLegacyScenario(`
      const pending = [now - 3000, now - 1000, now - 500];
      const overflow = { count: 1, at: now - 800 };
      store.update(keys.app, () => record({
        ...window(30, now + 60000), pending, overflow,
      }));
      store.update(legacy, () => record({
        ...window(10, now + 120000), balanceSentAt: now - 2000, readAt: now - 1000,
      }));
      admitJira(undefined, keys, false);
      const migrated = store.read(keys.app)?.complexity;
      console.log(JSON.stringify({
        remaining: migrated?.remaining,
        pendingKept: JSON.stringify(migrated?.pending) === JSON.stringify(pending),
      }));
    `);
    expect(result).toEqual({ remaining: 7, pendingKept: true });
  });

  it.each([false, true])(
    "keeps a saturated balance blocked through the first release (reverse=%s)",
    (reverse) => {
      const result = runLegacyScenario(`
      const reset = now + 60000;
      const sent = now - 1000;
      const pending = [sent + 100, sent + 200];
      store.update(keys.app, () => record({ ...window(30, reset), pending }));
      store.update(legacy, () => record({ ...window(1, reset), balanceSentAt: sent, readAt: sent }));
      admitJira(undefined, keys, false);
      const order = ${JSON.stringify(reverse)} ? [...pending].reverse() : pending;
      governor.release(keys.app, "complexity", order[0]);
      let refused = false;
      try {
        governor.admit("jira", keys.app, { windows: ["complexity"], reserve: null });
      } catch (error) {
        if (!(error instanceof TrackerRateLimited)) throw error;
        refused = true;
      }
      admitJira(undefined, keys, false);
      governor.release(keys.app, "complexity", order[1]);
      console.log(JSON.stringify({
        refused, afterBoth: store.read(keys.app)?.complexity.remaining,
      }));
    `);
      expect(result).toEqual({ refused: true, afterBoth: 1 });
    },
  );

  it("counts reservations from the send time of a delayed ordinary legacy answer", () => {
    const result = runLegacyScenario(`
      const reset = now + 60000;
      const sent = now - 1000;
      const pending = [sent, sent + 200];
      store.update(keys.app, () => record({ ...window(30, reset), pending }));
      governor.observe(legacy, { complexity: window(10, reset) }, sent, null);
      admitJira(undefined, keys, false);
      console.log(JSON.stringify(store.read(keys.app)?.complexity.remaining));
    `);
    expect(result).toBe(8);
  });

  it("accounts for outstanding reservations in old persisted answers without a send time", () => {
    const result = runLegacyScenario(`
      const reset = now + 60000;
      const pending = [now - 1000];
      store.update(keys.app, () => record({ ...window(30, reset), pending }));
      store.update(legacy, () => record({ ...window(10, reset), readAt: now - 500 }));
      admitJira(undefined, keys, false);
      console.log(JSON.stringify(store.read(keys.app)?.complexity.remaining));
    `);
    expect(result).toBe(9);
  });

  it("confirms an estimated window when the legacy window has the same balance and reset", () => {
    const result = runLegacyScenario(`
      const reset = now + 60000;
      store.update(keys.app, () => record({ ...window(10, reset), estimated: true }));
      store.update(legacy, () => record(window(10, reset)));
      admitJira(undefined, keys, false);
      console.log(JSON.stringify(store.read(keys.app)?.complexity.estimated ?? false));
    `);
    expect(result).toBe(false);
  });

  it("drops a rolled-forward estimate when a legacy reading replaces it", () => {
    const result = runLegacyScenario(`
      store.update(keys.app, () => record({
        ...window(99, now + 3600000), readAt: now - 5000, estimated: true, pending: [now - 5000],
      }));
      store.update(legacy, () => record({ ...window(10, now + 120000), balanceSentAt: now - 2000 }));
      admitJira(undefined, keys, false);
      const migrated = store.read(keys.app)?.complexity;
      console.log(JSON.stringify({
        remaining: migrated?.remaining,
        estimated: migrated?.estimated ?? false,
      }));
    `);
    expect(result).toEqual({ remaining: 10, estimated: false });
  });

  it("carries a legacy limit without a balance into a hold-only identity record", () => {
    const result = runLegacyScenario(`
      store.update(keys.app, () => ({ ...record(), limitedUntil: now + 1000, why: "identity hold" }));
      store.update(legacy, () => record({ limit: 100, remaining: null, resetAt: now + 120000 }));
      admitJira(undefined, keys, false);
      const migrated = store.read(keys.app)?.complexity;
      console.log(JSON.stringify({ limit: migrated?.limit, reset: migrated?.resetAt - now }));
    `);
    expect(result).toEqual({ limit: 100, reset: 120_000 });
  });

  it("observes the hourly limit and holds a refused credential before its next search", async () => {
    const base = "https://example.atlassian.net";
    const token = "fixture-jira-hourly-key";
    const store = memoryBudgetStore();
    const governor = budgetGovernor(store);
    const auth = jiraAuthorization({ kind: "bearer", token });
    const key = jiraBudgetKey(base, `Bearer ${token}`);
    let calls = 0;
    const fetchImpl = Object.assign(
      async () => {
        calls++;
        return new Response("{}", {
          status: 429,
          headers: {
            "RateLimit-Policy": '"global-app-quota";q=65000;w=3600',
            RateLimit: '"global-app-quota";r=0;t=120',
            "Retry-After": "120",
            "RateLimit-Reason": "jira-quota-global-based",
          },
        });
      },
      { preconnect: () => undefined },
    );
    const transport = httpTransport(base, auth, fetchImpl, governor);
    const search = { method: "POST", path: "search/jql", probe: true } as const;

    const first = await transport(search).catch((error: unknown) => error);
    expect(first).toBeInstanceOf(TrackerRateLimited);
    const heldUntil = (first as TrackerRateLimited).resetAt;
    const owner = jiraBudgetKeys(base, `Bearer ${token}`).app;
    expect(store.read(owner)?.complexity.limit).toBe(65_000);
    expect(store.read(key)?.limitedUntil).toBe(heldUntil);

    const otherSite = httpTransport(
      "https://other.atlassian.net",
      auth,
      fetchImpl,
      governor,
    );
    const second = await otherSite(search).catch((error: unknown) => error);
    expect(second).toBeInstanceOf(TrackerRateLimited);
    expect((second as TrackerRateLimited).resetAt).toBe(heldUntil);
    expect(calls).toBe(1);
  });

  it("separates independent Jira credentials in the global app pool", async () => {
    const base = "https://example.atlassian.net";
    const store = memoryBudgetStore();
    const governor = budgetGovernor(store);
    const calls: string[] = [];
    const fetchImpl = Object.assign(
      async (_url: string | URL | Request, init?: RequestInit) => {
        const header = new Headers(init?.headers).get("Authorization") ?? "";
        calls.push(header);
        if (header === "Bearer first-token")
          return new Response("{}", {
            status: 429,
            headers: {
              "RateLimit-Policy": '"global-app-quota";q=65000;w=3600',
              RateLimit: '"global-app-quota";r=0;t=120',
              "Retry-After": "120",
              "RateLimit-Reason": "jira-quota-global-based",
            },
          });
        return Response.json(
          { issues: [] },
          {
            headers: {
              "RateLimit-Policy": '"global-app-quota";q=65000;w=3600',
              RateLimit: '"global-app-quota";r=65000;t=3500',
            },
          },
        );
      },
      { preconnect: () => undefined },
    );
    const search = {
      method: "POST",
      path: "search/jql",
      probe: true,
    } as const;
    const first = httpTransport(
      base,
      jiraAuthorization({ kind: "bearer", token: "first-token" }),
      fetchImpl,
      governor,
    );
    const refused = await first(search).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(TrackerRateLimited);
    const second = httpTransport(
      base,
      jiraAuthorization({ kind: "bearer", token: "second-token" }),
      fetchImpl,
      governor,
    );
    expect(await second(search)).toEqual({ issues: [] });
    expect(calls).toEqual(["Bearer first-token", "Bearer second-token"]);
  });

  it("shares the global app pool across sites for one Basic account across token rotations", () => {
    const first = `Basic ${Buffer.from("operator@example.com:first-token").toString("base64")}`;
    const rotated = `Basic ${Buffer.from("operator@example.com:second-token").toString("base64")}`;
    const other = `Basic ${Buffer.from("other@example.com:third-token").toString("base64")}`;
    const app = jiraBudgetKeys("https://one.atlassian.net", first).app;
    expect(jiraBudgetKeys("https://two.atlassian.net", rotated).app).toBe(app);
    expect(jiraBudgetKeys("https://two.atlassian.net", other).app).not.toBe(
      app,
    );
  });
});

function runLegacyScenario(scenario: string): unknown {
  const home = mkdtempSync(join(tmpdir(), "jira-legacy-quota-"));
  const quota = import.meta.resolve(
    "../../../../packages/harness/src/shared/tracker/jira/quota.ts",
  );
  const budget = import.meta.resolve("../../outbound/budget.ts");
  const time = import.meta.resolve("../../time.ts");
  const config = join(home, "bunfig.toml");
  writeFileSync(config, "");
  const script = `
    const { budgetGovernor, credentialKey, memoryBudgetStore, sqliteBudgetStore, TrackerRateLimited } =
      await import(${JSON.stringify(budget)});
    const { currentMs } = await import(${JSON.stringify(time)});
    const { admitJira, jiraBudgetKeys } = await import(${JSON.stringify(quota)});
    const store = sqliteBudgetStore();
    const governor = budgetGovernor(store);
    const legacy = credentialKey("jira", "app quota");
    const keys = jiraBudgetKeys("https://example.atlassian.net", "Bearer token");
    const now = currentMs();
    const empty = { limit: null, remaining: null, resetAt: null };
    const window = (remaining, resetAt) => ({ limit: 100, remaining, resetAt });
    const record = (complexity = empty) => ({
      requests: empty, complexity, limitedUntil: null, why: null, observedAt: now,
    });
    ${scenario}
  `;
  try {
    const run = Bun.spawnSync(
      [process.execPath, "--no-env-file", `--config=${config}`, "-e", script],
      { env: { ...process.env, HOME: home, USERPROFILE: home }, timeout: 5000 },
    );
    expectSpawnExit(run, 0);
    return JSON.parse(run.stdout.toString());
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function runPool(policy: "global" | "tenant"): {
  calls: number;
  refusal: string | null;
  rows: { caller: string; requests: number; cost: number; unit: string }[];
} {
  const home = mkdtempSync(join(tmpdir(), "jira-probe-budget-"));
  const config = join(home, "bunfig.toml");
  writeFileSync(config, "");
  try {
    const run = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        `--config=${config}`,
        join(import.meta.dir, "fixtures/jira-probe-budget.ts"),
        policy,
      ],
      { env: { ...process.env, HOME: home, USERPROFILE: home }, timeout: 5000 },
    );
    expectSpawnExit(run, 0);
    return JSON.parse(run.stdout.toString());
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const probeCharge = { caller: "probe", requests: 1, cost: 2, unit: "points" };

it("charges global app quota to one probe share across Jira sites", () => {
  const { calls, refusal, rows } = runPool("global");
  expect(calls).toBe(1);
  expect(refusal).toContain("change probes' share of Jira's hourly points");
  expect(rows).toHaveLength(2);
  expect(rows).toContainEqual(probeCharge);
  expect(rows).toContainEqual({ ...probeCharge, requests: 0, cost: 0 });
});

it("keeps the tenant quotas of separate Jira sites independent", () => {
  const { calls, refusal, rows } = runPool("tenant");
  expect(calls).toBe(2);
  expect(refusal).toContain("change probes' share of Jira's hourly points");
  expect(rows).toEqual([probeCharge, probeCharge]);
});
