/** `jig budget` reports each provider account's day against its daily cap, from the budget record. */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  providerAccountSpend,
  providerLine,
} from "../../../../packages/harness/src/budget/provider-accounts.ts";
import type { MachineAccount } from "../../../../packages/harness/src/shared/machine-file/config.ts";
import { providerIdentity } from "../../../../packages/harness/src/shared/machine-file/provider-account.ts";
import { BUDGET_MIGRATIONS } from "../../../../plugin/shared/outbound/schema.ts";
import {
  closeDatabase,
  openDatabase,
} from "../../../../plugin/shared/records/db.ts";
import {
  ACCOUNT_DAY_ROWS,
  dayStages,
  reservePass,
  settlePass,
} from "../../../../packages/harness/src/shared/outbound/provider-budget.ts";
import { keepUsageReading } from "../../../../packages/harness/src/shared/machine-file/usage-windows.ts";
import {
  currentMs,
  isoFromMs,
  parseMs,
} from "../../../../plugin/shared/time.ts";
import { dump } from "../../../../plugin/shared/yaml.ts";

const roots: string[] = [];
const paths: string[] = [];
afterEach(() => {
  for (const p of paths.splice(0)) closeDatabase(p);
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});
function temp(): string {
  const root = mkdtempSync(join(tmpdir(), "jig-budget-provider-"));
  roots.push(root);
  return root;
}

const CREDENTIAL = "op://Jig/router/credential";
const BASE = "https://openrouter.ai/api";
const IDENTITY = providerIdentity("openrouter", CREDENTIAL, BASE);

/** One pass that ended now on the router account at `cost`, else unknown at `reserved`. */
function pass(
  path: string,
  launch: string,
  stage: string,
  cost: number | null,
  reserved = 0,
): void {
  const at = currentMs();
  const row = {
    launch,
    account: IDENTITY,
    provider: "openrouter",
    stage,
    item: null,
    repository: null,
    reservedMicros: reserved,
  };
  reservePass({ ...row, zone: "UTC", at }, path);
  settlePass(
    {
      launch,
      costMicros: cost,
      source: cost === null ? "unknown" : "priced",
      model: null,
      inputTokens: null,
      outputTokens: null,
      zone: "UTC",
      at,
    },
    row,
    path,
  );
}

const ROUTER: MachineAccount = {
  name: "router",
  vendor: "claude",
  configDir: "/accounts/router",
  identity: IDENTITY,
  maxPerAccount: 2,
  provider: {
    harness: "claude-code",
    provider: "openrouter",
    baseUrl: BASE,
    credential: CREDENTIAL,
    billing: "pay-per-token",
    spendCap: { daily: "20.00", perRun: "2.50", timezone: "UTC" },
    models: null,
  },
};

test("each provider account's day totals against its cap, an unknown cost counted at its reservation", () => {
  const path = join(temp(), "budget.sqlite");
  paths.push(path);
  pass(path, "a", "Rearm", 1_800_000);
  pass(path, "b", "Rearm", 3_000_000);
  pass(path, "c", "Pickup", null, 2_500_000);
  const [row] = providerAccountSpend(
    [
      ROUTER,
      {
        name: "work",
        vendor: "claude",
        configDir: "/accounts/work",
        identity: "me@example.com",
        maxPerAccount: 2,
      },
    ],
    currentMs(),
    path,
  );
  expect(row).toMatchObject({
    account: "router",
    usedMicros: 7_300_000,
    spentMicros: 4_800_000,
    capMicros: 20_000_000,
    passes: 3,
    unknown: 1,
    estimated: 2,
    overCeiling: 1,
    stages: [
      { stage: "Rearm", passes: 2, micros: 4_800_000 },
      { stage: "Pickup", passes: 1, micros: 2_500_000 },
    ],
  });
  expect(providerLine(row as NonNullable<typeof row>)).toContain(
    "$7.30 of its $20.00 daily cap (3 passes, 2 priced from configuration, 1 cost unknown, counted at its reservation, 1 past the per-run ceiling); costliest stages Rearm $4.80, Pickup $2.50",
  );
});

test("the budget includes an overnight reservation in used spend and its stage", () => {
  const path = join(temp(), "budget.sqlite");
  paths.push(path);
  const started = parseMs("2026-11-29T23:50:00Z");
  const now = parseMs("2026-11-30T00:10:00Z");
  const row = {
    launch: "overnight",
    account: IDENTITY,
    provider: "openrouter",
    stage: "Rearm",
    item: null,
    repository: null,
    reservedMicros: 2_500_000,
  };
  expect(reservePass({ ...row, zone: "UTC", at: started }, path)).toBe(true);
  expect(providerAccountSpend([ROUTER], now, path)[0]).toMatchObject({
    usedMicros: 2_500_000,
    spentMicros: 0,
    passes: 0,
    running: 1,
    stages: [{ stage: "Rearm", passes: 1, micros: 2_500_000 }],
  });

  expect(
    settlePass(
      {
        launch: row.launch,
        costMicros: 1_000_000,
        source: "reported",
        model: null,
        inputTokens: null,
        outputTokens: null,
        zone: "UTC",
        at: now,
      },
      row,
      path,
    ),
  ).toBe(true);
  expect(providerAccountSpend([ROUTER], started, path)[0]).toMatchObject({
    usedMicros: 0,
    passes: 0,
    running: 0,
    stages: [],
  });
});

test("a day's rows and the open reservations are each found by an index", () => {
  const path = join(temp(), "budget.sqlite");
  paths.push(path);
  const opened = openDatabase({
    path,
    migrations: BUDGET_MIGRATIONS,
  });
  if (!opened.ok) throw new Error(opened.failure.reason);
  const plan = opened.value
    .query(`EXPLAIN QUERY PLAN SELECT COUNT(*) FROM ${ACCOUNT_DAY_ROWS}`)
    .all(IDENTITY, "2026-11-30") as { detail: string }[];
  expect(
    plan.map((step) => step.detail).filter((d) => /provider_pass/.test(d)),
  ).toEqual([
    "SEARCH provider_pass USING INDEX provider_pass_account_day (account=? AND day=?)",
    "SEARCH provider_pass USING INDEX provider_pass_account_open (account=?)",
  ]);
});

test("the report's rows stay one per stage and cost source however many reservations are open", () => {
  const path = join(temp(), "budget.sqlite");
  paths.push(path);
  const at = parseMs("2026-11-30T00:10:00Z");
  for (let i = 0; i < 30; i++)
    reservePass(
      {
        launch: `open-${i}`,
        account: IDENTITY,
        provider: "openrouter",
        stage: i % 2 === 0 ? "Procedure" : "Rearm",
        item: null,
        repository: null,
        reservedMicros: 100_000,
        zone: "UTC",
        at,
      },
      path,
    );
  expect(dayStages(IDENTITY, "2026-12-01", null, path)).toHaveLength(2);
  expect(
    providerAccountSpend([ROUTER], parseMs("2026-12-01T00:10:00Z"), path)[0],
  ).toMatchObject({
    usedMicros: 3_000_000,
    passes: 0,
    running: 30,
    stages: [
      { stage: "Procedure", passes: 15, micros: 1_500_000 },
      { stage: "Rearm", passes: 15, micros: 1_500_000 },
    ],
  });
});

test("a partly priced pass of unknown cost counts what it reported beside its reservation", () => {
  const path = join(temp(), "budget.sqlite");
  paths.push(path);
  const at = currentMs();
  const row = {
    launch: "part",
    account: IDENTITY,
    provider: "openrouter",
    stage: "Rearm",
    item: null,
    repository: null,
    reservedMicros: 2_000_000,
  };
  reservePass({ ...row, zone: "UTC", at }, path);
  settlePass(
    {
      launch: "part",
      costMicros: 10_000_000,
      source: "unknown",
      model: null,
      inputTokens: null,
      outputTokens: null,
      zone: "UTC",
      at,
    },
    row,
    path,
  );
  expect(providerAccountSpend([ROUTER], at, path)[0]).toMatchObject({
    usedMicros: 12_000_000,
    spentMicros: 10_000_000,
    unknown: 1,
    stages: [{ stage: "Rearm", passes: 1, micros: 12_000_000 }],
  });
});

test("jig budget lists the machine file's provider accounts with their day", () => {
  const root = temp();
  const jigHome = join(root, "jig");
  mkdirSync(jigHome, { recursive: true });
  writeFileSync(
    join(jigHome, "dispatch.yaml"),
    dump({
      credential_command: ["op", "read", "--no-newline"],
      repositories: [],
      accounts: [
        {
          name: "router",
          kind: "provider",
          harness: "claude-code",
          provider: "openrouter",
          base_url: BASE,
          credential: CREDENTIAL,
          spend_cap: { daily: "20.00" },
        },
      ],
    }),
  );
  const path = join(root, "budget.sqlite");
  paths.push(path);
  pass(path, "a", "Rearm", 1_800_000);
  const jig = resolve(
    import.meta.dir,
    "../../../../packages/harness/src/host-commands.ts",
  );
  const ledger = resolve(
    import.meta.dir,
    "../../../../plugin/shared/outbound/ledger.ts",
  );
  const script = `import {runHostCommand} from ${JSON.stringify(jig)}; import {withLedgerPath} from ${JSON.stringify(ledger)}; const place=()=>{throw Error('none')}; process.exit(await withLedgerPath(${JSON.stringify(path)},()=>runHostCommand("budget",["--json"],place)));`;
  const result = Bun.spawnSync([process.execPath, "--eval", script], {
    env: { ...process.env, JIG_HOME: jigHome },
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(result, 0);
  const answer = JSON.parse(result.stdout.toString());
  expect(answer.providerAccounts).toEqual([
    expect.objectContaining({
      account: "router",
      provider: "openrouter",
      usedMicros: 1_800_000,
      capMicros: 20_000_000,
      passes: 1,
    }),
  ]);
});

const GO_CREDENTIAL = "op://Jig/opencode-go/credential";
const GO_BASE = "https://opencode.ai/zen/go/v1";
const GO: MachineAccount = {
  name: "go",
  vendor: "opencode",
  configDir: "/accounts/go",
  identity: providerIdentity("opencode-go", GO_CREDENTIAL, GO_BASE),
  maxPerAccount: 2,
  provider: {
    harness: "opencode",
    provider: "opencode-go",
    baseUrl: GO_BASE,
    credential: GO_CREDENTIAL,
    billing: "flat-rate",
    spendCap: null,
    models: null,
  },
};

/** Keep the go account's windows as a launch's wrapper reads them, into the dispatch state at `root`. */
function readWindows(root: string, nowMs: number): string[] {
  const at = (hours: number) => isoFromMs(nowMs + hours * 3_600_000);
  const resets = [at(2), at(30), at(300)];
  keepUsageReading(
    {
      account: GO.name,
      identity: GO.identity,
      askedAt: isoFromMs(nowMs),
      readAt: isoFromMs(nowMs),
      windows: {
        rolling: { status: "ok", percent: 42, resetsAt: resets[0] as string },
        weekly: { status: "ok", percent: 61.5, resetsAt: resets[1] as string },
        monthly: {
          status: "rate-limited",
          percent: 100,
          resetsAt: resets[2] as string,
        },
      },
      failure: null,
    },
    root,
  );
  return resets;
}

test("an OpenCode Go account's line names each usage window's percent and reset", async () => {
  const root = temp();
  const path = join(root, "budget.sqlite");
  paths.push(path);
  const now = currentMs();
  const [rolling, weekly, monthly] = readWindows(root, now);
  const [row] = providerAccountSpend([GO], now, path, root);
  expect(row?.usage).toMatchObject({
    readAt: isoFromMs(now),
    windows: {
      rolling: { percent: 42, resetsAt: rolling },
      weekly: { percent: 61.5, resetsAt: weekly },
      monthly: { status: "rate-limited", percent: 100, resetsAt: monthly },
    },
    failure: null,
  });
  const line = providerLine(row as NonNullable<typeof row>);
  expect(line).toContain(
    `usage read ${isoFromMs(now)}: rolling 42% (resets ${rolling}), weekly 61.5% (resets ${weekly}), monthly 100% (spent, resets ${monthly})`,
  );
});

test("jig budget --json carries an OpenCode Go account's usage windows", async () => {
  const root = temp();
  const home = join(root, "home");
  const jigHome = join(root, "jig");
  mkdirSync(jigHome, { recursive: true });
  writeFileSync(
    join(jigHome, "dispatch.yaml"),
    dump({
      credential_command: ["op", "read", "--no-newline"],
      repositories: [],
      accounts: [
        {
          name: "go",
          kind: "provider",
          harness: "opencode",
          provider: "opencode-go",
          base_url: GO_BASE,
          credential: GO_CREDENTIAL,
          billing: "flat-rate",
          config_dir: "/accounts/go",
        },
      ],
    }),
  );
  const [rolling] = readWindows(
    join(home, ".local", "state", "jig", "dispatch"),
    currentMs(),
  );
  const path = join(root, "budget.sqlite");
  paths.push(path);
  const jig = resolve(
    import.meta.dir,
    "../../../../packages/harness/src/host-commands.ts",
  );
  const ledger = resolve(
    import.meta.dir,
    "../../../../plugin/shared/outbound/ledger.ts",
  );
  const script = `import {runHostCommand} from ${JSON.stringify(jig)}; import {withLedgerPath} from ${JSON.stringify(ledger)}; const place=()=>{throw Error('none')}; process.exit(await withLedgerPath(${JSON.stringify(path)},()=>runHostCommand("budget",["--json"],place)));`;
  const result = Bun.spawnSync([process.execPath, "--eval", script], {
    env: { ...process.env, JIG_HOME: jigHome, HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(result, 0);
  const answer = JSON.parse(result.stdout.toString());
  expect(answer.providerAccounts).toEqual([
    expect.objectContaining({
      account: "go",
      provider: "opencode-go",
      usage: expect.objectContaining({
        windows: expect.objectContaining({
          rolling: { status: "ok", percent: 42, resetsAt: rolling },
        }),
      }),
    }),
  ]);
  expect(result.stdout.toString()).not.toContain("sk-go-budget-test-key");
});
