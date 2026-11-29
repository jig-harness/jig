/** Admission of a pay-per-token provider account against its daily spend cap, with the provider admission hold lifted for the test. */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDatabase } from "../../shared/records/db.ts";
import { setDefaultLedgerPath } from "../../shared/outbound/ledger.ts";
import {
  launchPass,
  reservePass,
  settlePass,
} from "../../shared/outbound/provider-budget.ts";
import { nextDayStartMs } from "../../shared/outbound/provider-money.ts";
import { currentMs, isoFromMs } from "../../shared/time.ts";
import {
  admitRearm,
  admitTakeover,
  type LaunchKind,
  slotTable,
} from "../lib/accounts.ts";
import { admission } from "../lib/actions/admission.ts";
import { waits } from "../lib/actions/launch.ts";
import type { LaunchRecord, ReadRecord } from "../lib/launches.ts";
import type { MachineAccount } from "../lib/machine-config.ts";
import {
  PROVIDER_ADMISSION_HOLD,
  providerIdentity,
  setProviderAdmissionHold,
} from "../lib/provider-account.ts";
import type { AllowList } from "../lib/provider-allow.ts";
import { reserveLaunch, spendOf } from "../lib/provider-spend.ts";
import type { Action } from "../lib/types.ts";
import { writeWall } from "../lib/walls.ts";

const ON = { on: true } as const;
const ALLOW: AllowList = { repo: "example-org/alpha", providers: ["example"] };

let roots: string[] = [];
let ledger = "";
let restoreHold: () => void = () => undefined;

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "provider-spend-"));
  roots.push(root);
  ledger = join(root, "budget.sqlite");
  setDefaultLedgerPath(ledger);
  restoreHold = setProviderAdmissionHold(null);
});
afterEach(() => {
  restoreHold();
  setDefaultLedgerPath(null);
  closeDatabase(ledger);
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots = [];
});

function metered(
  name: string,
  cap: { daily: string; perRun: string | null; timezone?: string },
): MachineAccount {
  const credential = `op://Jig/${name}/credential`;
  return {
    name,
    vendor: "claude",
    configDir: `/accounts/${name}`,
    identity: providerIdentity("example", credential, "https://example.test"),
    maxPerAccount: 2,
    provider: {
      harness: "claude-code",
      provider: "example",
      baseUrl: "https://example.test",
      credential,
      billing: "pay-per-token",
      spendCap: { timezone: "UTC", ...cap },
      models: null,
    },
  };
}

function stateRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "provider-spend-state-"));
  roots.push(root);
  return root;
}

function pass(): LaunchKind {
  return {
    kind: "pass",
    deadlineSec: 5400,
    codex: ON,
    stage: "rearm",
    allowed: ALLOW,
  };
}

/** Spend `micros` of the account's day, as one ended pass. */
function spent(account: MachineAccount, micros: number, at: number): void {
  const launch = `spent-${micros}-${at}`;
  const row = {
    launch,
    account: account.identity,
    provider: "example",
    stage: "Rearm",
    item: null,
    repository: null,
    reservedMicros: 0,
  };
  reservePass({ ...row, zone: "UTC", at });
  settlePass(
    {
      launch,
      costMicros: micros,
      source: "reported",
      model: null,
      inputTokens: null,
      outputTokens: null,
      zone: "UTC",
      at,
    },
    row,
  );
}

function launchRecord(account: MachineAccount, id: string): LaunchRecord {
  return {
    version: 1,
    id,
    token: "t",
    action: "rearm",
    repo: "example-org/alpha",
    repoPath: "/repos/alpha",
    pr: 7,
    account: account.name,
    vendor: "claude",
    configDir: account.configDir,
    wallBackoffMs: 1000,
    replaces: null,
    facts: "f",
    createdAt: isoFromMs(currentMs()),
    workspace: null,
    attempts: [],
    item: null,
    agentId: null,
    model: null,
    effort: null,
    released: false,
    command: null,
    marker: null,
    provider: {
      provider: "example",
      harness: "claude-code",
      baseUrl: "https://example.test",
      identity: account.identity,
    },
  };
}

describe("a pay-per-token provider account's spend cap", () => {
  it("keeps the production hold in force outside this seam", () => {
    expect(PROVIDER_ADMISSION_HOLD).not.toBeNull();
    expect(PROVIDER_ADMISSION_HOLD).not.toContain("spend cap");
  });

  it("does not start a launch whose reservation would pass the day's cap, and says why on the item", () => {
    const now = currentMs();
    const router = metered("router", { daily: "20.00", perRun: "2.50" });
    spent(router, 18_000_000, now);
    const table = slotTable([router], [], now, stateRoot());
    const refused = admitRearm(table, null, pass());
    expect(refused).toEqual({ waits: expect.any(String) });
    const why = "waits" in refused ? refused.waits : "";
    const boundary = isoFromMs(nextDayStartMs(now, "UTC"));
    expect(why).toContain("no account has a free slot within its spend cap");
    expect(why).toContain(
      `rate-limited by its spend cap until ${boundary}: $18.00 of its $20.00 daily cap is spent or reserved`,
    );
    expect(why).toContain("a pass reserves $2.50");
    const action = { stage: "rearm", target: "PR #7" } as Action;
    const decided = admission(
      {
        table,
        last: null,
        records: [],
        codexOptIn: ON,
        passDeadlineSec: 5400,
      },
      action,
      new Set(),
      3600,
      null,
      ALLOW,
    );
    expect(decided).toEqual({ waits: why });
    // The wait is the outcome the item's row shows.
    expect(waits(action, why, null)).toMatchObject({
      target: "PR #7",
      outcome: "waits",
      detail: expect.stringContaining(`spend cap until ${boundary}`),
    });
  });

  it("admits a launch the remaining cap covers, and counts its reservation for the next one", () => {
    const now = currentMs();
    const router = metered("router", { daily: "20.00", perRun: "2.50" });
    spent(router, 15_000_000, now);
    const table = slotTable([router], [], now, stateRoot());
    const admitted = admitRearm(table, null, pass());
    expect("admitted" in admitted && admitted.admitted.account.name).toBe(
      "router",
    );
    const [slots] = table;
    if (slots === undefined) throw new Error("no slots");
    expect(reserveLaunch(slots, launchRecord(router, "first"), now)).toBe(true);
    expect(launchPass("first")).toMatchObject({
      reservedMicros: 2_500_000,
      source: "reserved",
      item: "PR #7",
    });
    reserveLaunch(slots, launchRecord(router, "second"), now);
    // $15.00 spent and $5.00 reserved leave nothing for a third pass.
    expect(admitRearm(table, null, pass())).toEqual({
      waits: expect.stringContaining("rate-limited by its spend cap"),
    });
    // The tick's next reading sees the same day from the budget record.
    expect(spendOf(router, now)?.usedMicros).toBe(20_000_000);
  });

  it("reserves the mean of the account's last passes without a ceiling, else a tenth of its cap", () => {
    const now = currentMs();
    const router = metered("router", { daily: "20.00", perRun: null });
    expect(spendOf(router, now)?.reservationMicros).toBe(2_000_000);
    spent(router, 1_000_000, now);
    spent(router, 3_000_000, now + 1);
    expect(spendOf(router, now)?.reservationMicros).toBe(2_000_000);
    spent(router, 6_000_000, now + 2);
    expect(spendOf(router, now)?.reservationMicros).toBe(3_333_333);
  });

  it("covers nothing once the remaining cap is zero or less, whatever the reservation", () => {
    const now = currentMs();
    const router = metered("router", { daily: "1.00", perRun: "0.000001" });
    spent(router, 1_000_000, now);
    expect(
      admitRearm(slotTable([router], [], now, stateRoot()), null, pass()),
    ).toEqual({
      waits: expect.stringContaining("rate-limited by its spend cap"),
    });
  });

  it("is read after the allow list and the account's park, in the design's order", () => {
    const now = currentMs();
    const router = metered("router", { daily: "20.00", perRun: "2.50" });
    spent(router, 19_000_000, now);
    const root = stateRoot();
    const refusedByList = admitRearm(slotTable([router], [], now, root), null, {
      ...pass(),
      allowed: { repo: "example-org/alpha", providers: ["anthropic"] },
    });
    expect("waits" in refusedByList && refusedByList.waits).toStartWith(
      "provider-not-allowed",
    );
    writeWall(
      {
        account: "router",
        vendor: "claude",
        configDir: router.configDir,
        resetAt: isoFromMs(now + 3_600_000),
        source: "a test park",
        refusal: "too-costly",
      },
      root,
    );
    const table = slotTable([router], [], now, root);
    const replaced: ReadRecord = {
      record: launchRecord(router, "replaced"),
      state: { kind: "pending" },
      result: null,
    };
    expect(admitTakeover(table, replaced, 5400, ON, ALLOW)).toEqual({
      waits: expect.stringContaining("is walled until"),
    });
  });

  it("refuses a takeover on its account's slot as the cap refuses a new launch", () => {
    const now = currentMs();
    const router = metered("router", { daily: "20.00", perRun: "2.50" });
    spent(router, 18_000_000, now);
    const table = slotTable([router], [], now, stateRoot());
    const replaced: ReadRecord = {
      record: launchRecord(router, "replaced"),
      state: { kind: "pending" },
      result: null,
    };
    expect(admitTakeover(table, replaced, 5400, ON, ALLOW)).toEqual({
      waits: expect.stringContaining("router: rate-limited by its spend cap"),
    });
  });

  it("is still behind the hold while the hold stands", () => {
    restoreHold();
    restoreHold = () => undefined;
    const now = currentMs();
    const router = metered("router", { daily: "20.00", perRun: "2.50" });
    expect(
      admitRearm(slotTable([router], [], now, stateRoot()), null, pass()),
    ).toEqual({ waits: expect.stringContaining("configured, not admitted") });
  });
});
