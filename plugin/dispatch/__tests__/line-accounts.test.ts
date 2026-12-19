import { afterEach, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ownIdentity } from "../../shared/liveness.ts";
import { withLedgerPath } from "../../shared/outbound/ledger.ts";
import {
  reservePass,
  settlePass,
} from "../../shared/outbound/provider-budget.ts";
import { closeDatabase } from "../../shared/records/db.ts";
import { parseMs } from "../../shared/time.ts";
import {
  type WorkerLease as WorkerLeaseRecord,
  workerLeasesDirectory as leasesDir,
} from "../../shared/worker-leases.ts";
import type { LineAccount } from "../lib/dashboard-contract.ts";
import { localDashboardSource } from "../lib/dashboard-source.ts";
import { readLine, stateAnswer, writeLine } from "../lib/line-store.ts";
import { buildLine } from "../lib/line.ts";
import { parseMachineConfigText } from "../lib/machine-config.ts";
import { closeStateDb } from "../lib/state.ts";
import { accountsOf } from "../lib/tick-line.ts";
import { input, NOW, record } from "./line-fixtures.ts";

const nowMs = parseMs(NOW);
const zone = "Europe/Amsterdam";
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    closeStateDb(root);
    closeDatabase(join(root, "budget.sqlite"));
    rmSync(root, { force: true, recursive: true });
  }
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "jig-line-accounts-"));
  roots.push(root);
  const configuration = parseMachineConfigText(
    `credential_command: [/bin/false]
accounts:
  - name: metered
    kind: provider
    harness: claude-code
    provider: openrouter
    base_url: https://openrouter.ai/api
    credential: op://Test/metered/credential
    config_dir: ${join(root, "metered")}
    model: example/frontier
    spend_cap: {daily: "20", per_run: "3.25", timezone: ${zone}}
    max_per_account: 3
    tiers: [standard]
    stages: [pickup, rearm]
  - name: plan
    kind: provider
    harness: claude-code
    provider: anthropic
    credential: op://Test/plan/credential
    config_dir: ${join(root, "plan")}
    billing: flat-rate
  - name: subscription
    vendor: claude
    config_dir: ${join(root, "subscription")}
    identity: person@example.invalid
    outside_consumers: [review-service]
workers:
  roles:
    scout:
      accounts: [metered, subscription]
    review:
      account: metered
`,
    join(root, "dispatch.yaml"),
  );
  if (!configuration.ok) throw new Error(configuration.failure.reason);
  const { value: machine } = configuration;
  const metered = machine.accounts.find(
    (account) => account.name === "metered",
  );
  if (metered === undefined)
    throw new Error("metered account fixture is missing");
  const workerRoot = join(root, "workers");
  return {
    root,
    ledger: join(root, "budget.sqlite"),
    workerRoot,
    metered,
    show: () =>
      accountsOf(
        machine,
        [record({ account: metered.name, configDir: metered.configDir })],
        nowMs,
        { on: true },
        undefined,
        [],
        root,
        workerRoot,
      ),
  };
}

function putLease(
  workerRoot: string,
  id: string,
  holder = ownIdentity(),
): void {
  const dir = leasesDir(workerRoot);
  mkdirSync(dir, { recursive: true });
  const lease: WorkerLeaseRecord = {
    version: 1,
    id,
    run_id: "run",
    brief_id: id,
    role: "scout",
    account: "metered",
    acquired_at: NOW,
    holder,
  };
  writeFileSync(join(dir, `${id}.json`), JSON.stringify(lease));
}

it("derives account routing, dispatch and worker slots, and current cap totals", () => {
  const { ledger, metered, show, workerRoot } = fixture();
  putLease(workerRoot, "active");
  putLease(workerRoot, "dead", { ...ownIdentity(), pid: 999_999_999 });
  const pass = {
    account: metered.identity,
    provider: "openrouter",
    stage: "Rearm",
    item: null,
    repository: null,
    reservedMicros: 500_000,
  };
  const end = {
    model: null,
    inputTokens: null,
    outputTokens: null,
    zone,
    at: nowMs,
  };
  withLedgerPath(ledger, () => {
    expect(
      settlePass(
        {
          ...end,
          launch: "settled",
          costMicros: 1_500_000,
          source: "reported",
        },
        { ...pass, launch: "settled" },
      ),
    ).toBe(true);
    expect(
      settlePass(
        {
          ...end,
          launch: "partially-known",
          costMicros: 100_000,
          source: "unknown",
        },
        { ...pass, launch: "partially-known" },
      ),
    ).toBe(true);
    expect(
      reservePass({
        ...pass,
        launch: "running",
        zone,
        at: nowMs - 86_400_000,
        reservedMicros: 2_000_000,
      }),
    ).toBe(true);

    const [paid, plan, subscription] = show();
    expect(paid).toMatchObject({
      name: "metered",
      provider: "openrouter",
      vendor: "claude",
      harness: "claude-code",
      model: "example/frontier",
      billing: "pay-per-token",
      stages: ["pickup", "rearm"],
      tiers: ["standard"],
      workerRoles: ["scout", "review"],
      weight: { configured: 100 },
      cap: 3,
      held: 1,
      dispatchHeld: 1,
      workerHeld: 1,
      spendCap: {
        capMicros: 20_000_000,
        perRunMicros: 3_250_000,
        spentMicros: 1_600_000,
        reservedMicros: 2_500_000,
        usedMicros: 4_100_000,
        unavailable: false,
        day: "2026-11-03",
        zone,
        resetAt: "2026-11-03T23:00:00.000Z",
      },
    });
    expect(plan).toMatchObject({
      provider: "anthropic",
      billing: "flat-rate",
      workerHeld: 0,
    });
    expect(plan?.spendCap).toBeUndefined();
    expect(subscription).toMatchObject({
      harness: "claude-code",
      billing: "subscription",
      outsideConsumers: ["review-service"],
      workerRoles: ["scout"],
    });
    expect(subscription?.provider).toBeUndefined();
    expect(subscription?.model).toBeUndefined();
    expect(subscription?.spendCap).toBeUndefined();
  });
  expect(readdirSync(leasesDir(workerRoot)).sort()).toEqual([
    "active.json",
    "dead.json",
  ]);
});

it("distinguishes an unreadable cap record and leases from known zero", () => {
  const { ledger, root, show, workerRoot } = fixture();
  const before = withLedgerPath(ledger, show)[0];
  expect(before).toMatchObject({
    workerHeld: 0,
    spendCap: {
      spentMicros: 0,
      reservedMicros: 0,
      usedMicros: 0,
      unavailable: false,
    },
  });
  expect(existsSync(ledger)).toBe(false);
  expect(existsSync(workerRoot)).toBe(false);

  writeFileSync(ledger, "unreadable database");
  putLease(workerRoot, "active");
  writeFileSync(join(leasesDir(workerRoot), "broken.json"), "{}");
  const after = withLedgerPath(ledger, show);
  expect(after[0]).toMatchObject({
    dispatchHeld: 1,
    spendCap: {
      spentMicros: null,
      reservedMicros: null,
      usedMicros: null,
      unavailable: true,
    },
  });
  for (const account of after) {
    expect(account.workerHeld).toBeUndefined();
    expect(account.workerLeasesUnread).toBeTruthy();
    expect(account.workerLeasesUnread).not.toContain(root);
  }
});

it("overlays newer worker leases on read and leaves the stored line alone", () => {
  const { ledger, root, show, workerRoot } = fixture();
  const accounts = withLedgerPath(ledger, show);
  const line = buildLine(input({ accounts }));
  writeLine(line, "{}", root);
  putLease(workerRoot, "started-after-tick");

  const live = stateAnswer(nowMs, root, workerRoot);
  expect(live.ok && live.value.line?.accounts[0]?.workerHeld).toBe(1);
  const historical = stateAnswer(nowMs, root, null);
  expect(historical.ok && historical.value.line?.accounts[0]?.workerHeld).toBe(
    0,
  );
  expect(readLine(root)).toEqual({ ok: true, value: line });
});

it("overlays the workers beside a live custom root and none on a snapshot", async () => {
  const root = join(
    mkdtempSync(join(tmpdir(), "jig-line-source-")),
    "dispatch",
  );
  roots.push(dirname(root));
  mkdirSync(root, { recursive: true });
  writeLine(
    buildLine(
      input({
        accounts: [
          {
            name: "metered",
            vendor: "claude",
            cap: 2,
            held: 0,
            wall: null,
            wallUnrecorded: false,
            notAdmitted: null,
            workerHeld: 0,
          },
        ],
      }),
    ),
    "{}",
    root,
  );
  putLease(join(dirname(root), "workers"), "live");
  const live = await localDashboardSource(root).state(nowMs, null);
  expect(live.ok && live.value.line?.accounts[0]?.workerHeld).toBe(1);
  const snapshot = await localDashboardSource(root, undefined, false).state(
    nowMs,
    null,
  );
  expect(snapshot.ok && snapshot.value.line?.accounts[0]?.workerHeld).toBe(0);
});

it("keeps reading an older account and window with all the new fields absent", () => {
  const { root } = fixture();
  const old: LineAccount = {
    name: "legacy",
    vendor: "claude",
    cap: 2,
    held: 1,
    wall: null,
    wallUnrecorded: false,
    notAdmitted: null,
    usage: {
      readAt: NOW,
      failure: null,
      windows: [
        {
          name: "weekly",
          resetsAt: "2026-11-04T00:00:00.000Z",
          status: "ok",
          percent: 40,
        },
      ],
    },
  };
  const line = buildLine(input({ accounts: [old] }));
  writeLine(line, "{}", root);
  const answer = stateAnswer(nowMs, root, null);
  expect(answer.ok && answer.value.line?.accounts).toEqual([old]);
});
