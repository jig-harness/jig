/**
 * The end of a launch on a provider account: its cost on the budget record
 * and the ledger, and a provider's refusal parking its account by class, read
 * from recorded answers of the harness programs. The provider admission hold
 * is lifted for the test, so admission shows what stands behind it.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { closeDatabase } from "../../shared/records/db.ts";
import { ok } from "../../shared/outcome.ts";
import {
  ledgerReport,
  setDefaultLedgerPath,
} from "../../shared/outbound/ledger.ts";
import {
  launchPass,
  reservePass,
} from "../../shared/outbound/provider-budget.ts";
import { nextDayStartMs } from "../../shared/outbound/provider-money.ts";
import { currentMs, isoFromMs, parseMs } from "../../shared/time.ts";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { accountStartupNeeds } from "../lib/account-startup.ts";
import { admitRearm, type LaunchKind, slotTable } from "../lib/accounts.ts";
import { writeRecord, type LaunchRecord } from "../lib/launches.ts";
import { providerDriveAccountAvailable } from "../lib/drive-wall.ts";
import {
  readMachineConfig,
  type MachineAccount,
  type MachineConfig,
} from "../lib/machine-config.ts";
import {
  providerIdentity,
  setProviderAdmissionHold,
} from "../../shared/machine-file/provider-account.ts";
import { settleProviderEnd } from "../lib/provider-pass-end.ts";
import { creditNeeds } from "../lib/provider-park.ts";
import { spendOf } from "../lib/provider-spend.ts";
import { accountWall } from "../lib/walls.ts";

const FIXTURES = resolve(
  import.meta.dir,
  "../../shared/__tests__/fixtures/provider-answers",
);
const SESSION = "0b6d8f2e-1c3a-4e5f-9a7b-2d4c6e8f0a1b";
const ON = { on: true } as const;
const OPEN_CODE_USAGE = {
  inputTokens: 105,
  outputTokens: 25,
  model: null,
  costUsd: 1.25,
};

let roots: string[] = [];
let ledger = "";
let restoreHold: () => void = () => undefined;

function temp(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

beforeEach(() => {
  ledger = join(temp("provider-end-ledger-"), "budget.sqlite");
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

function account(
  name: string,
  billing: "pay-per-token" | "flat-rate",
  zone = "UTC",
): MachineAccount {
  const credential = `op://Jig/${name}/credential`;
  return {
    name,
    vendor: "claude",
    configDir: temp(`provider-end-${name}-`),
    identity: providerIdentity(
      "openrouter",
      credential,
      "https://openrouter.ai/api",
    ),
    maxPerAccount: 2,
    provider: {
      harness: "claude-code",
      provider: "openrouter",
      baseUrl: "https://openrouter.ai/api",
      credential,
      billing,
      spendCap:
        billing === "flat-rate"
          ? null
          : { daily: "20.00", perRun: null, timezone: zone },
      models: [{ id: "some-model", price: { input: "3.00", output: "15.00" } }],
    },
  };
}

function launchOn(
  a: MachineAccount,
  action: LaunchRecord["action"] = "pickup",
): LaunchRecord {
  return {
    version: 1,
    id: `launch-${a.name}`,
    token: "t",
    action,
    repo: "Example-Org/Alpha",
    repoPath: "/repos/alpha",
    pr: null,
    account: a.name,
    vendor: "claude",
    configDir: a.configDir,
    wallBackoffMs: 3_600_000,
    replaces: null,
    facts: "f",
    createdAt: isoFromMs(currentMs() - 60_000),
    workspace: null,
    attempts: [],
    item: "ENG-4",
    agentId: null,
    model: null,
    effort: null,
    released: false,
    command: null,
    marker: null,
    sessionId: SESSION,
    provider: {
      provider: "openrouter",
      harness: "claude-code",
      baseUrl: "https://openrouter.ai/api",
      identity: a.identity,
    },
  };
}

function machine(a: MachineAccount) {
  return () =>
    ok({ accounts: [a], wallBackoffMs: 3_600_000 } as unknown as MachineConfig);
}

/** Put the usage transcript under the account's directory, as Claude Code writes it. */
function transcript(a: MachineAccount): void {
  const project = join(a.configDir, "projects", "work-tree");
  mkdirSync(project, { recursive: true });
  copyFileSync(
    join(FIXTURES, "claude-code-transcript-usage.jsonl"),
    join(project, `${SESSION}.jsonl`),
  );
}

function answer(name: string): string {
  return readFileSync(join(FIXTURES, name), "utf8");
}

function pass(): LaunchKind {
  return { kind: "pass", deadlineSec: 5400, codex: ON, stage: "pickup" };
}

/** An OpenCode JSON stream is the launch's only per-pass provider evidence. */
function openCodeEvent(type: "step_finish" | "error"): string {
  if (type === "step_finish")
    return JSON.stringify({
      type,
      sessionID: "ses_abcdefgh",
      part: {
        cost: 1.25,
        tokens: {
          input: 100,
          output: 20,
          reasoning: 5,
          cache: { read: 5, write: 0 },
        },
      },
    });
  return JSON.stringify({
    type,
    sessionID: "ses_abcdefgh",
    error: { type: "provider.auth", status: 401, message: "Invalid API key" },
  });
}

describe("a provider pass's cost", () => {
  it("is costed from the configured price when the provider reports none, and has its ledger row", () => {
    const metered = account("router", "pay-per-token");
    transcript(metered);
    const record = launchOn(metered);
    settleProviderEnd(
      record,
      { code: 0, output: "done" },
      { readMachine: machine(metered), root: temp("provider-end-state-") },
    );
    expect(launchPass(record.id)).toMatchObject({
      costMicros: 1_800_000,
      source: "priced",
      model: "some-model",
      inputTokens: 400_000,
      outputTokens: 40_000,
      stage: "Pickup",
      item: "ENG-4",
      repository: "example-org/alpha",
    });
    expect(spendOf(metered, currentMs())?.usedMicros).toBe(1_800_000);
    const rows = ledgerReport({}).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      system: "model-provider:openrouter",
      operation: "Pickup",
      caller: "dispatch",
      unit: "micro-dollars",
      cost: 1_800_000,
      estimated: 1,
      unknownCost: 0,
      repositories: [
        expect.objectContaining({ repository: "example-org/alpha" }),
      ],
    });
  });

  it("never prices tokens a transcript names no model for at the launch's model", () => {
    const metered = account("unnamed-tokens", "pay-per-token");
    const project = join(metered.configDir, "projects", "work-tree");
    mkdirSync(project, { recursive: true });
    const usage = {
      input_tokens: 1_000,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      output_tokens: 200,
    };
    writeFileSync(
      join(project, `${SESSION}.jsonl`),
      JSON.stringify({ type: "assistant", message: { id: "m1", usage } }),
    );
    const record = launchOn(metered);
    settleProviderEnd(
      record,
      { code: 0, model: "some-model" },
      { readMachine: machine(metered), root: temp("provider-end-state-") },
    );
    expect(launchPass(record.id)).toMatchObject({
      source: "unknown",
      costMicros: null,
      inputTokens: 1_000,
      reservedMicros: 2_000_000,
    });
    expect(spendOf(metered, currentMs())?.usedMicros).toBe(2_000_000);
  });

  it("is unknown with no transcript, and keeps the reservation for the day", () => {
    const metered = account("router", "pay-per-token");
    const record = launchOn(metered);
    settleProviderEnd(
      record,
      { code: 0 },
      { readMachine: machine(metered), root: temp("provider-end-state-") },
    );
    expect(launchPass(record.id)).toMatchObject({
      source: "unknown",
      costMicros: null,
      reservedMicros: 2_000_000,
    });
    expect(spendOf(metered, currentMs())).toMatchObject({
      usedMicros: 2_000_000,
      unknown: 1,
    });
    expect(ledgerReport({}).rows[0]).toMatchObject({ unknownCost: 1, cost: 0 });
  });

  it("costs an OpenCode pass from its retained JSON events", () => {
    const metered = account("opencode-router", "pay-per-token");
    const record = { ...launchOn(metered), vendor: "opencode" };
    settleProviderEnd(
      record,
      { code: 0, output: openCodeEvent("step_finish") },
      {
        readMachine: machine(metered),
        root: temp("provider-end-state-"),
      },
    );
    expect(launchPass(record.id)).toMatchObject({
      costMicros: 1_250_000,
      source: "reported",
      inputTokens: 105,
      outputTokens: 25,
    });
  });

  it("does not record $0.00 reported spend when OpenCode reports cost === 0 with positive tokens", () => {
    const metered = account("opencode-unpriced", "pay-per-token");
    if (metered.provider === undefined) throw new Error("expected provider");
    const noPrices: MachineAccount = {
      ...metered,
      provider: { ...metered.provider, models: null },
    };
    const record = { ...launchOn(noPrices), vendor: "opencode" };
    const zeroCost = JSON.stringify({
      type: "step_finish",
      sessionID: "ses_abcdefgh",
      part: {
        cost: 0,
        tokens: {
          input: 1_000,
          output: 200,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
      },
    });
    settleProviderEnd(
      record,
      { code: 0, output: zeroCost },
      { readMachine: machine(noPrices), root: temp("provider-end-state-") },
    );
    expect(launchPass(record.id)).toMatchObject({
      source: "unknown",
      costMicros: null,
      inputTokens: 1_000,
      outputTokens: 200,
    });
  });

  it("uses OpenCode usage accumulated before its bounded output tail", () => {
    const metered = account("opencode-stream", "pay-per-token");
    const record = { ...launchOn(metered), vendor: "opencode" };
    settleProviderEnd(
      record,
      {
        code: 0,
        model: "openrouter/some-model",
        output: openCodeEvent("step_finish"),
        usage: {
          inputTokens: 210,
          outputTokens: 50,
          model: null,
          costUsd: 2.5,
        },
      },
      { readMachine: machine(metered), root: temp("provider-end-state-") },
    );
    expect(launchPass(record.id)).toMatchObject({
      costMicros: 2_500_000,
      model: "openrouter/some-model",
      inputTokens: 210,
      outputTokens: 50,
    });
  });

  it("keeps OpenCode cost unknown when stream collection found incomplete usage", () => {
    const metered = account("opencode-incomplete-stream", "pay-per-token");
    const record = { ...launchOn(metered), vendor: "opencode" };
    settleProviderEnd(
      record,
      {
        code: 1,
        output: openCodeEvent("step_finish"),
        usage: null,
      },
      { readMachine: machine(metered), root: temp("provider-end-state-") },
    );
    expect(launchPass(record.id)).toMatchObject({
      source: "unknown",
      costMicros: null,
      inputTokens: null,
      outputTokens: null,
      reservedMicros: 2_000_000,
    });
    expect(spendOf(metered, currentMs())?.usedMicros).toBe(2_000_000);
  });

  it("keeps what a partly priced pass reported beside its reservation when no price covers the rest", () => {
    const metered = account("opencode-partly", "pay-per-token");
    if (metered.provider === undefined) throw new Error("expected provider");
    const noPrices: MachineAccount = {
      ...metered,
      provider: { ...metered.provider, models: null },
    };
    const record = { ...launchOn(noPrices), vendor: "opencode" };
    settleProviderEnd(
      record,
      {
        code: 0,
        usage: {
          inputTokens: 210,
          outputTokens: 50,
          model: null,
          costUsd: null,
          partlyReported: {
            costUsd: 10,
            unpricedInputTokens: 105,
            unpricedOutputTokens: 25,
          },
        },
      },
      { readMachine: machine(noPrices), root: temp("provider-end-state-") },
    );
    expect(launchPass(record.id)).toMatchObject({
      source: "unknown",
      costMicros: 10_000_000,
      reservedMicros: 2_000_000,
    });
    expect(spendOf(noPrices, currentMs())).toMatchObject({
      usedMicros: 12_000_000,
      unknown: 1,
    });
    expect(ledgerReport({}).rows[0]).toMatchObject({
      unknownCost: 1,
      cost: 10_000_000,
    });
  });

  it("keeps an OpenCode reservation when a failed pass may have unfinished usage", () => {
    const metered = account("opencode-interrupted", "pay-per-token");
    const record = { ...launchOn(metered), vendor: "opencode" };
    expect(
      reservePass({
        launch: record.id,
        account: metered.identity,
        provider: "openrouter",
        stage: "Pickup",
        item: record.item,
        repository: record.repo.toLowerCase(),
        reservedMicros: 3_000_000,
        zone: "UTC",
        at: currentMs(),
      }),
    ).toBe(true);
    settleProviderEnd(
      record,
      {
        code: null,
        signal: "SIGTERM",
        timedOut: true,
        usage: OPEN_CODE_USAGE,
      },
      { readMachine: machine(metered), root: temp("provider-end-state-") },
    );
    expect(launchPass(record.id)).toMatchObject({
      source: "unknown",
      costMicros: 1_250_000,
      reservedMicros: 3_000_000,
      inputTokens: 105,
      outputTokens: 25,
    });
    expect(spendOf(metered, currentMs())).toMatchObject({
      usedMicros: 4_250_000,
      unknown: 1,
    });
    expect(ledgerReport({}).rows[0]).toMatchObject({ unknownCost: 1 });
  });

  it("keeps an OpenCode reservation when its output drain was incomplete", () => {
    const metered = account("opencode-undrained", "pay-per-token");
    const record = { ...launchOn(metered, "rearm"), vendor: "opencode" };
    settleProviderEnd(
      record,
      { code: 0, usage: OPEN_CODE_USAGE, outputTruncated: true },
      {
        readMachine: machine(metered),
        root: temp("provider-end-state-"),
        drivePassesCompleted: true,
      },
    );
    expect(launchPass(record.id)).toMatchObject({
      source: "unknown",
      costMicros: 1_250_000,
      reservedMicros: 2_000_000,
    });
    expect(spendOf(metered, currentMs())).toMatchObject({
      usedMicros: 3_250_000,
      unknown: 1,
    });
  });

  it("keeps the tokens and zero cost of a failed flat-rate OpenCode pass", () => {
    const flat = account("opencode-flat", "flat-rate");
    const record = { ...launchOn(flat), vendor: "opencode" };
    settleProviderEnd(
      record,
      { code: 1, usage: OPEN_CODE_USAGE },
      { readMachine: machine(flat), root: temp("provider-end-state-") },
    );
    expect(launchPass(record.id)).toMatchObject({
      source: "flat",
      costMicros: 0,
      inputTokens: 105,
      outputTokens: 25,
    });
    expect(ledgerReport({}).rows[0]).toMatchObject({
      unit: "flat-rate",
      cost: 0,
    });
  });

  for (const drivePassesCompleted of [true, false]) {
    it(`settles a non-zero OpenCode re-arm with model pass completion: ${drivePassesCompleted}`, () => {
      const metered = account("opencode-structured-stop", "pay-per-token");
      const record = { ...launchOn(metered, "rearm"), vendor: "opencode" };
      settleProviderEnd(
        record,
        { code: DRIVE_EXIT.NOT_SETTLED, usage: OPEN_CODE_USAGE },
        {
          readMachine: machine(metered),
          root: temp("provider-end-state-"),
          drivePassesCompleted,
        },
      );
      expect(launchPass(record.id)).toMatchObject({
        source: drivePassesCompleted ? "reported" : "unknown",
        costMicros: 1_250_000,
        inputTokens: 105,
        outputTokens: 25,
      });
      expect(spendOf(metered, currentMs())?.usedMicros).toBe(
        drivePassesCompleted ? 1_250_000 : 3_250_000,
      );
    });
  }

  it("is recorded as flat on a flat-rate plan, priced per token never", () => {
    const flat = account("plan", "flat-rate");
    transcript(flat);
    const record = launchOn(flat);
    settleProviderEnd(
      record,
      { code: 0 },
      { readMachine: machine(flat), root: temp("provider-end-state-") },
    );
    expect(launchPass(record.id)).toMatchObject({
      source: "flat",
      costMicros: 0,
    });
    expect(ledgerReport({}).rows[0]).toMatchObject({
      unit: "flat-rate",
      cost: 0,
    });
  });
});

describe("pricing a pass whose usage names no model", () => {
  const usage = {
    inputTokens: 1_000_000,
    outputTokens: 0,
    model: null,
    costUsd: null,
  };
  for (const [name, model, expected] of [
    [
      "prices the started model by its entry, past its prefix and variant",
      "openrouter/some-model#high",
      { source: "priced", costMicros: 3_000_000 },
    ],
    [
      "never prices a model the list lacks by the list's one entry",
      "openrouter/other-model",
      { source: "unknown", costMicros: null },
    ],
  ] as const)
    it(name, () => {
      const metered = account(`priced-${expected.source}`, "pay-per-token");
      const record = { ...launchOn(metered), vendor: "opencode" };
      settleProviderEnd(
        record,
        { code: 0, usage, model },
        { readMachine: machine(metered), root: temp("provider-end-state-") },
      );
      expect(launchPass(record.id)).toMatchObject({ ...expected, model });
    });

  for (const [name, vendor, expected] of [
    [
      "never prices an OpenCode pass started on no model by the list's one entry",
      "opencode",
      { source: "unknown", costMicros: null },
    ],
    [
      "prices a Claude Code pass that names no model by the list's one entry",
      "claude",
      { source: "priced", costMicros: 3_000_000 },
    ],
  ] as const)
    it(name, () => {
      const metered = account(`unnamed-${vendor}`, "pay-per-token");
      const record = { ...launchOn(metered), vendor };
      settleProviderEnd(
        record,
        { code: 0, usage, model: null },
        { readMachine: machine(metered), root: temp("provider-end-state-") },
      );
      expect(launchPass(record.id)).toMatchObject({ ...expected, model: null });
    });
});

describe("a provider's refusal of a pass", () => {
  const localIt = process.platform === "win32" ? it.skip : it;
  for (const [status, kind] of [
    [402, "too-costly"],
    [429, "rate-limited"],
  ] as const) {
    localIt(
      `keeps flat-rate settlement and ${kind} parking with an invalid local file`,
      () => {
        const flat = account("prepaid", "flat-rate");
        const root = mkdtempSync(join(homedir(), ".jig-provider-end-state-"));
        roots.push(root);
        const file = join(root, "dispatch.yaml");
        writeFileSync(
          file,
          `credential_command: [credential-client]
wall_backoff: 3h
accounts:
  - name: ${flat.name}
    kind: provider
    harness: claude-code
    provider: openrouter
    base_url: https://openrouter.ai/api
    config_dir: ${flat.configDir}
    credential: op://Jig/${flat.name}/credential
    billing: flat-rate
`,
        );
        writeFileSync(
          join(root, "dispatch.local.yaml"),
          "accounts: {prepaid: {billing: pay-per-token}}",
          { mode: 0o600 },
        );
        const record = launchOn(flat);
        transcript(flat);
        expect(
          settleProviderEnd(
            record,
            {
              code: 1,
              refusal: { class: kind, status, resetAtMs: null, evidence: kind },
            },
            { readMachine: () => readMachineConfig(file), root },
          ),
        ).toEqual({
          refused: true,
          parked: true,
        });
        expect(launchPass(record.id)).toMatchObject({
          source: "flat",
          costMicros: 0,
        });
        const wall = accountWall(flat, currentMs(), root);
        expect(wall).toMatchObject({ refusal: kind });
        if (wall?.since === undefined)
          throw new Error("expected a provider refusal wall with a start time");
        const since = parseMs(wall.since);
        expect(wall.resetAt).toBe(
          isoFromMs(
            status === 402
              ? nextDayStartMs(since, "UTC")
              : since + 3 * 3_600_000,
          ),
        );
      },
    );
  }

  it("parks an OpenCode drive after its retained error event reports a refusal", () => {
    const metered = account("opencode-drive", "pay-per-token");
    const root = temp("provider-end-state-");
    const settled = settleProviderEnd(
      { ...launchOn(metered, "rearm"), vendor: "opencode" },
      { code: 1, output: openCodeEvent("error") },
      { readMachine: machine(metered), root },
    );
    expect(settled).toEqual({ refused: true, parked: true });
  });

  it("parks an OpenCode drive from a streamed refusal after its output tail moved on", () => {
    const metered = account("opencode-streamed-refusal", "pay-per-token");
    const root = temp("provider-end-state-");
    const settled = settleProviderEnd(
      { ...launchOn(metered, "rearm"), vendor: "opencode" },
      {
        code: 1,
        output: "x".repeat(8192),
        refusal: {
          class: "rate-limited",
          status: 429,
          resetAtMs: null,
          evidence: "the provider answered 429 (rate-limited)",
        },
      },
      { readMachine: machine(metered), root },
    );
    expect(settled).toEqual({ refused: true, parked: true });
  });

  it("429: the account waits until the reset it names, and is retried then without a person", () => {
    const metered = account("router", "pay-per-token");
    const root = temp("provider-end-state-");
    const before = currentMs();
    settleProviderEnd(
      launchOn(metered),
      { code: 1, output: answer("claude-code-429-try-again.txt") },
      { readMachine: machine(metered), root },
    );
    const wall = accountWall(metered, before, root);
    expect(wall).toMatchObject({ refusal: "rate-limited" });
    const reset = parseMs(wall?.resetAt ?? "");
    expect(reset - before).toBeGreaterThanOrEqual(20_000);
    expect(reset - before).toBeLessThan(25_000);
    expect(
      admitRearm(slotTable([metered], [], before, root), null, pass()),
    ).toEqual({
      waits: expect.stringContaining("walled until"),
    });
    const after = slotTable([metered], [], reset + 1, root);
    expect("admitted" in admitRearm(after, null, pass())).toBe(true);
    expect(creditNeeds([metered], before, root)).toEqual([]);
    expect(accountStartupNeeds([metered], root)).toEqual([]);
  });

  it("402: the account is parked until the next day in its cap's zone, with one need", () => {
    const metered = account("router", "pay-per-token", "Europe/Amsterdam");
    const root = temp("provider-end-state-");
    const before = currentMs();
    settleProviderEnd(
      launchOn(metered),
      { code: 1, output: answer("claude-code-402.txt") },
      { readMachine: machine(metered), root },
    );
    const wall = accountWall(metered, before, root);
    expect(wall).toMatchObject({
      refusal: "too-costly",
      resetAt: isoFromMs(nextDayStartMs(currentMs(), "Europe/Amsterdam")),
    });
    const needs = creditNeeds([metered], before, root);
    expect(needs).toHaveLength(1);
    expect(needs[0]).toMatchObject({
      repo: "host",
      cause: "account-credit",
      target: "credit of account router",
      act: "Do",
      reason: expect.stringContaining("too costly"),
    });
    expect(
      admitRearm(slotTable([metered], [], before, root), null, pass()),
    ).toEqual({
      waits: expect.stringContaining("walled until"),
    });
  });

  it("walls a spent OpenCode account until its park lifts", () => {
    const metered = {
      ...account("opencode-credit", "pay-per-token"),
      vendor: "opencode" as const,
    };
    const root = temp("provider-end-state-");
    const record = launchOn(metered, "rearm");
    const provider = record.provider;
    if (provider === undefined) throw new Error("provider launch is required");
    const launch = {
      ...record,
      vendor: metered.vendor,
      provider: { ...provider, harness: "opencode" as const },
      pr: 7,
    };
    writeRecord(launch, root);
    const before = currentMs();
    const settled = settleProviderEnd(
      launch,
      { code: 1, output: answer("opencode-200-spent-credit.txt") },
      { readMachine: machine(metered), root },
    );
    expect(settled).toEqual({ refused: true, parked: true });
    const wallDir = join(root, "walls", metered.name);
    const files = readdirSync(wallDir);
    expect(
      settleProviderEnd(
        launch,
        {
          code: DRIVE_EXIT.QUOTA_PARKED,
          output: answer("opencode-200-spent-credit.txt"),
        },
        { readMachine: machine(metered), root, driveRefusalRecorded: true },
      ),
    ).toEqual({ refused: true, parked: true });
    expect(readdirSync(wallDir)).toEqual(files);
    const wall = accountWall(metered, before, root);
    expect(wall).toMatchObject({ refusal: "too-costly" });
    expect(creditNeeds([metered], before, root)).toEqual([
      expect.objectContaining({
        cause: "account-credit",
        target: `credit of account ${metered.name}`,
      }),
    ]);
    expect(
      admitRearm(slotTable([metered], [], before, root), null, pass()),
    ).toEqual({
      waits: expect.stringContaining("walled until"),
    });
    expect(
      providerDriveAccountAvailable(
        7,
        metered.identity,
        before,
        launch.id,
        root,
      ),
    ).toBe(false);
    const after = parseMs(wall?.resetAt ?? "") + 1;
    expect(
      providerDriveAccountAvailable(
        7,
        metered.identity,
        after,
        launch.id,
        root,
      ),
    ).toBe(true);
    expect(
      providerDriveAccountAvailable(
        8,
        metered.identity,
        after,
        launch.id,
        root,
      ),
    ).toBe(false);
    expect(
      "admitted" in
        admitRearm(slotTable([metered], [], after, root), null, pass()),
    ).toBe(true);
  });

  it("401: the account fails as unauthorized, held with its one sign-in need", () => {
    const metered = account("router", "pay-per-token");
    const root = temp("provider-end-state-");
    settleProviderEnd(
      launchOn(metered),
      { code: 1, output: answer("codex-401.txt") },
      { readMachine: machine(metered), root },
    );
    const needs = accountStartupNeeds([metered], root);
    expect(needs).toHaveLength(1);
    expect(needs[0]).toMatchObject({ cause: "account-sign-in" });
    expect(accountWall(metered, currentMs(), root)?.source).toContain(
      "unauthorized",
    );
    expect(creditNeeds([metered], currentMs(), root)).toEqual([]);
  });

  it("preserves a refusal when a stopped pass exits zero, then clears it on a completed pass", () => {
    const metered = account("router", "pay-per-token");
    const root = temp("provider-end-state-");
    const options = { readMachine: machine(metered), root };
    settleProviderEnd(
      launchOn(metered),
      { code: 1, output: answer("codex-401.txt") },
      options,
    );
    const started = currentMs();
    for (const flags of [{ interrupted: true }, { timedOut: true }] as const) {
      settleProviderEnd(
        launchOn(metered),
        { code: 0, started, ...flags },
        options,
      );
      expect(accountStartupNeeds([metered], root)).toMatchObject([
        { cause: "account-sign-in" },
      ]);
    }
    settleProviderEnd(launchOn(metered), { code: 0, started }, options);
    expect(accountStartupNeeds([metered], root)).toEqual([]);
  });

  it("another tool's 401 in the pass's output holds nothing", () => {
    const metered = account("router", "pay-per-token");
    const root = temp("provider-end-state-");
    settleProviderEnd(
      launchOn(metered),
      { code: 1, output: "gh api returned HTTP 401: Bad credentials\n" },
      { readMachine: machine(metered), root },
    );
    expect(accountWall(metered, currentMs(), root)).toBeNull();
    expect(accountStartupNeeds([metered], root)).toEqual([]);
  });

  it("an ordinary failure parks nothing", () => {
    const metered = account("router", "pay-per-token");
    const root = temp("provider-end-state-");
    settleProviderEnd(
      launchOn(metered),
      { code: 1, output: answer("no-refusal.txt") },
      { readMachine: machine(metered), root },
    );
    expect(accountWall(metered, currentMs(), root)).toBeNull();
  });

  it("a flat-rate account's 429 with a named reset is its wall: nothing is admitted before the reset, and no spend cap is read", () => {
    const flat = account("plan", "flat-rate");
    const root = temp("provider-end-state-");
    const before = currentMs();
    settleProviderEnd(
      launchOn(flat),
      {
        code: 1,
        output: answer("flat-rate-429-reset-at.txt").replace(
          "2026-11-29T14:00:00Z",
          isoFromMs(before + 7_200_000),
        ),
      },
      { readMachine: machine(flat), root },
    );
    const wall = accountWall(flat, before, root);
    expect(wall).toMatchObject({
      refusal: "rate-limited",
      resetAt: isoFromMs(before + 7_200_000),
    });
    const walled = slotTable([flat], [], before + 3_600_000, root);
    expect(walled[0]?.spend).toBeNull();
    expect(admitRearm(walled, null, pass())).toEqual({
      waits: expect.stringContaining("walled until"),
    });
    expect(
      "admitted" in
        admitRearm(
          slotTable([flat], [], before + 7_200_001, root),
          null,
          pass(),
        ),
    ).toBe(true);
  });
});
