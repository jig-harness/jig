/** `jig budget` reports each provider account's day against its daily cap, from the budget record. */
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  providerAccountSpend,
  providerLine,
} from "../../budget/provider-accounts.ts";
import type { MachineAccount } from "../../dispatch/lib/machine-config.ts";
import { providerIdentity } from "../../dispatch/lib/provider-account.ts";
import { closeDatabase } from "../records/db.ts";
import { reservePass, settlePass } from "../outbound/provider-budget.ts";
import { currentMs } from "../time.ts";
import { dump } from "../yaml.ts";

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
  const jig = resolve(import.meta.dir, "../../jig.ts");
  const ledger = resolve(import.meta.dir, "../outbound/ledger.ts");
  const script = `import {main} from ${JSON.stringify(jig)}; import {withLedgerPath} from ${JSON.stringify(ledger)}; process.exit(await withLedgerPath(${JSON.stringify(path)},()=>main(["budget","--json"])));`;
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
