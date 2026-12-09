/** An account's `tiers`: what the machine file accepts, how pickup tier derivation works, and how admission filters by complexity tier. */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { slotTable } from "../lib/accounts.ts";
import {
  pickupTierAccounts,
  servesTier,
  tierRefusal,
} from "../lib/account-tiers.ts";
import { admission } from "../lib/actions/admission.ts";
import { optionalLaunchFields } from "../lib/launch-record-options.ts";
import type { ReadRecord } from "../lib/launches.ts";
import {
  type MachineAccount,
  parseMachineConfigText,
  readMachineConfig,
} from "../lib/machine-config.ts";
import {
  assignPickupTiers,
  deriveBatchTier,
  derivePickupTier,
} from "../lib/pickup-tier.ts";
import { addProviderNeed } from "../lib/provider-allow.ts";
import type { Action, RepoReport } from "../lib/types.ts";
import { loadCatalogText } from "../../skills/drive-pr/scripts/lib/change-areas-catalog.ts";

const localIt = process.platform === "win32" ? it.skip : it;

/** The machine file with one subscription account whose entry ends with `extra`. */
function parsed(extra: string) {
  return parseMachineConfigText(
    `accounts:\n  - {name: work, vendor: claude, config_dir: /tmp/work, identity: me@example.com${extra}}\n`,
    "dispatch.yaml",
  );
}

describe("an account's tiers in the machine file", () => {
  it("reads a left-out list as every complexity tier", () => {
    const read = parsed("");
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const work = read.value.accounts[0] as MachineAccount;
    expect(work.tiers).toBeUndefined();
    for (const tier of ["simple", "standard", "complex"] as const)
      expect(servesTier(work, tier)).toBe(true);
  });

  it("keeps a valid list on a subscription account", () => {
    const read = parsed(", tiers: [simple, standard]");
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const work = read.value.accounts[0] as MachineAccount;
    expect(work.tiers).toEqual(["simple", "standard"]);
    expect(servesTier(work, "simple")).toBe(true);
    expect(servesTier(work, "standard")).toBe(true);
    expect(servesTier(work, "complex")).toBe(false);
    expect(tierRefusal(work, "complex")).toBe(
      "serves simple, standard, not complex",
    );
  });

  it("keeps a valid list on a provider account", () => {
    const read = parseMachineConfigText(
      [
        "credential_command: [op, read, --no-newline]",
        "accounts:",
        "  - name: cheap",
        "    kind: provider",
        "    harness: claude-code",
        "    provider: openrouter",
        "    base_url: https://openrouter.ai/api",
        "    credential: op://Jig/cheap/credential",
        "    billing: flat-rate",
        "    stages: [pickup]",
        "    tiers: [simple, standard]",
        "",
      ].join("\n"),
      "dispatch.yaml",
    );
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const cheap = read.value.accounts[0] as MachineAccount;
    expect(cheap.tiers).toEqual(["simple", "standard"]);
  });

  for (const [value, says] of [
    ["[urgent]", "unknown tier urgent"],
    ["[execution]", "unknown tier execution"],
    ["[simple, simple]", "lists simple twice"],
    ["[]", "is empty"],
    ["simple", "must be a list"],
    ["null", "must be a list"],
    ["[123]", "must list tier names"],
  ] as const)
    it(`refuses ${value}, naming the account and the value`, () => {
      const read = parsed(`, tiers: ${value}`);
      expect(read.ok).toBe(false);
      if (read.ok) return;
      expect(read.failure.code).toBe("invalid");
      expect(read.failure.reason).toContain("dispatch.yaml");
      expect(read.failure.reason).toContain("accounts[0].tiers");
      expect(read.failure.reason).toContain("work");
      expect(read.failure.reason).toContain(says);
    });
});

describe("dispatch.local.yaml tiers override", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  localIt("applies a valid tiers override and records its source", () => {
    const dir = mkdtempSync(join(homedir(), ".jig-tiers-local-"));
    dirs.push(dir);
    const file = join(dir, "dispatch.yaml");
    const local = join(dir, "dispatch.local.yaml");
    writeFileSync(
      file,
      "accounts:\n  - {name: worker, vendor: claude, config_dir: /tmp/worker, identity: w@example.com}\n",
    );
    writeFileSync(
      local,
      "accounts:\n  worker:\n    tiers: [simple, standard]\n",
      { mode: 0o600 },
    );
    const read = readMachineConfig(file);
    expect(read.ok).toBe(true);
    if (!read.ok || !read.value) return;
    expect(read.value.accounts[0]?.tiers).toEqual(["simple", "standard"]);
    expect(read.value.localValues?.["accounts.worker.tiers"]).toEqual([
      "simple",
      "standard",
    ]);
    expect(read.value.localSources?.["accounts.worker.tiers"]).toBe(local);
  });

  localIt(
    "rejects an invalid tiers override and falls back with a localProblem",
    () => {
      const dir = mkdtempSync(join(homedir(), ".jig-tiers-local-"));
      dirs.push(dir);
      const file = join(dir, "dispatch.yaml");
      const local = join(dir, "dispatch.local.yaml");
      writeFileSync(
        file,
        "accounts:\n  - {name: worker, vendor: claude, config_dir: /tmp/worker, identity: w@example.com}\n",
      );
      writeFileSync(local, "accounts:\n  worker:\n    tiers: [bogus]\n", {
        mode: 0o600,
      });
      const read = readMachineConfig(file);
      expect(read.ok).toBe(true);
      if (!read.ok || !read.value) return;
      expect(read.value.accounts[0]?.tiers).toBeUndefined();
      expect(read.value.localProblem).toContain("tiers");
    },
  );
});

it("reports pickup accounts per tier, intersecting with pickup stage", () => {
  expect(
    pickupTierAccounts([
      { name: "cheap", stages: ["pickup"], tiers: ["simple", "standard"] },
      { name: "frontier" },
      { name: "rearm-only", stages: ["rearm"] },
    ]),
  ).toEqual({
    simple: ["cheap", "frontier"],
    standard: ["cheap", "frontier"],
    complex: ["frontier"],
  });
});

describe("pickup complexity tier derivation", () => {
  const dir = mkdtempSync(join(tmpdir(), "pickup-tier-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("derives simple, standard, and complex from type, size, and complex_flags", async () => {
    const values = {
      routing: {
        complex_flags: ["security", "has-migration"],
      },
    };
    expect(
      await derivePickupTier(
        { type: "task", size: "small", labels: [], title: "tidy script" },
        { values },
      ),
    ).toBe("simple");
    expect(
      await derivePickupTier(
        { type: "task", size: "xl", labels: [], title: "big cleanup" },
        { values },
      ),
    ).toBe("standard");
    expect(
      await derivePickupTier(
        { type: "bug", size: "medium", labels: [], title: "fix crash" },
        { values },
      ),
    ).toBe("standard");
    expect(
      await derivePickupTier(
        { type: "feature", size: "large", labels: [], title: "big feature" },
        { values },
      ),
    ).toBe("complex");
    expect(
      await derivePickupTier(
        {
          type: "bug",
          size: "small",
          labels: ["security"],
          title: "auth check",
        },
        { values },
      ),
    ).toBe("complex");
    expect(
      await derivePickupTier(
        { type: "spike", size: "xs", labels: [], title: "investigate" },
        { values },
      ),
    ).toBe("complex");
    expect(
      await derivePickupTier(
        { type: null, size: "small", labels: [], title: "mystery" },
        { values },
      ),
    ).toBe("complex");
  });

  it("elevates when a seeded catalog area carries a complex flag", async () => {
    const repo = join(dir, "repo");
    mkdirSync(join(repo, ".config"), { recursive: true });
    writeFileSync(
      join(repo, ".config", "change-areas.yaml"),
      [
        "areas:",
        "  auth:",
        "    paths: [src/auth/**]",
        "    tracker:",
        "      flags: [security]",
        "",
      ].join("\n"),
    );
    const values = {
      drive: { change_areas_catalog: ".config/change-areas.yaml" },
      do_item: { agents: { codearea_areas: { "area:auth": "auth" } } },
      routing: { complex_flags: ["security"] },
    };
    expect(
      await derivePickupTier(
        {
          type: "task",
          size: "small",
          labels: ["area:auth"],
          title: "update auth helper",
        },
        { values, root: repo },
      ),
    ).toBe("complex");
  });

  it("treats work_batch pickups as standard unless a member elevates to complex", async () => {
    const values = { routing: { complex_flags: ["security"] } };
    expect(
      await deriveBatchTier(
        [
          { type: "task", size: "xs", labels: [], title: "chore one" },
          { type: "task", size: "small", labels: [], title: "chore two" },
        ],
        { values },
      ),
    ).toBe("standard");
    expect(
      await deriveBatchTier(
        [
          { type: "bug", size: "small", labels: [], title: "bug one" },
          { type: "task", size: "small", labels: [], title: "chore two" },
        ],
        { values },
      ),
    ).toBe("standard");
    expect(
      await deriveBatchTier(
        [
          { type: "task", size: "small", labels: [], title: "chore one" },
          {
            type: "bug",
            size: "small",
            labels: ["security"],
            title: "sec fix",
          },
        ],
        { values },
      ),
    ).toBe("complex");
  });
});

const account = (
  name: string,
  opts: {
    stages?: MachineAccount["stages"];
    tiers?: MachineAccount["tiers"];
    maxPerAccount?: number;
  } = {},
): MachineAccount => ({
  name,
  vendor: "claude",
  configDir: `/tmp/config-${name}`,
  identity: `${name}@example.com`,
  maxPerAccount: opts.maxPerAccount ?? 2,
  ...(opts.stages === undefined ? {} : { stages: opts.stages }),
  ...(opts.tiers === undefined ? {} : { tiers: opts.tiers }),
});

const ROOT = "/nonexistent-state-root";

function record(id: string, on: string): ReadRecord {
  return {
    state: { kind: "pending" },
    record: {
      version: 1,
      id,
      token: "t",
      action: "pickup",
      repo: "o/r",
      repoPath: "/tmp/r",
      pr: null,
      account: on,
      vendor: "claude",
      configDir: `/tmp/config-${on}`,
      wallBackoffMs: 1000,
      replaces: null,
      facts: "f",
      createdAt: "2026-01-01T00:00:00.000Z",
      workspace: null,
      attempts: [],
      item: "#1",
      agentId: null,
      model: null,
      effort: null,
      released: false,
      command: null,
      marker: null,
    },
    result: null,
  };
}

function state(
  accounts: MachineAccount[],
  records: ReadRecord[] = [],
  last: string | null = null,
) {
  return {
    table: slotTable(accounts, records, Date.now(), ROOT),
    last,
    records,
    codexOptIn: { on: true } as const,
    passDeadlineSec: 5400,
  };
}

const action = (stage: Action["stage"], fields: Partial<Action> = {}) =>
  ({
    stage,
    target: stage === "pickup" ? "#12" : "PR #7",
    record: stage === "pickup" ? "tracker" : "forge",
    reason: "wanted",
    evidence: {},
    ...fields,
  }) satisfies Action;

function admitted(
  s: ReturnType<typeof state>,
  a: Action,
): string | { waits: string } {
  const answer = admission(s, a, new Set(), 10_800);
  return "admitted" in answer ? answer.admitted.account.name : answer;
}

describe("pickup admission with per-account complexity tiers", () => {
  const mixed = () => [
    account("cheap", { tiers: ["simple", "standard"] }),
    account("frontier"),
  ];

  it("admits a complex pickup only on the frontier account, whatever the turn", () => {
    for (const last of [null, "cheap", "frontier"])
      expect(
        admitted(
          state(mixed(), [], last),
          action("pickup", { tier: "complex" }),
        ),
      ).toBe("frontier");
  });

  it("admits simple and standard pickups on either account by the turn", () => {
    for (const tier of ["simple", "standard"] as const) {
      expect(
        admitted(state(mixed(), [], null), action("pickup", { tier })),
      ).toBe("cheap");
      expect(
        admitted(state(mixed(), [], "cheap"), action("pickup", { tier })),
      ).toBe("frontier");
      expect(
        admitted(state(mixed(), [], "frontier"), action("pickup", { tier })),
      ).toBe("cheap");
    }
  });

  it("waits when the frontier account is full and names the tier refusal on cheap", () => {
    const full = [record("r1", "frontier"), record("r2", "frontier")];
    const answer = admitted(
      state(mixed(), full),
      action("pickup", { tier: "complex" }),
    );
    expect(answer).toEqual({
      waits: expect.stringContaining("no account has a free slot"),
    });
    if (typeof answer !== "string") {
      expect(answer.waits).toContain(
        "cheap (serves simple, standard, not complex)",
      );
      expect(answer.waits).toContain("frontier weight 100 (effective 0), 2/2");
    }
  });

  it("waits naming the tier when no account serves that tier for pickup", () => {
    const accounts = [
      account("cheap", { tiers: ["simple", "standard"] }),
      account("rearm-only", { stages: ["rearm"] }),
    ];
    const answer = admitted(
      state(accounts),
      action("pickup", { tier: "complex" }),
    );
    expect(answer).toEqual({
      waits: expect.stringContaining(
        "no account serves the complex tier for pickup",
      ),
    });
    if (typeof answer !== "string") {
      expect(answer.waits).toContain(
        "cheap (serves simple, standard, not complex)",
      );
      expect(answer.waits).toContain("rearm-only (serves rearm, not pickup)");
      expect(answer.waits).not.toContain("no account has a free slot");
    }
  });

  it("does not gate non-pickup stages on account.tiers", () => {
    const accounts = [account("cheap", { tiers: ["simple"] })];
    for (const stage of ["rearm", "followup", "steward"] as const)
      expect(admitted(state(accounts), action(stage))).toBe("cheap");
  });
});

describe("fail-closed tier derivation, catalog trust boundary, and secondary paths", () => {
  const dir = mkdtempSync(join(tmpdir(), "pickup-tier-fail-closed-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const simpleIssue = {
    type: "task",
    size: "small",
    labels: ["area:security"],
    title: "docs: update readme",
    nativeType: null,
  };

  it("fails closed to complex on invalid routing configuration", async () => {
    const tier = await derivePickupTier(simpleIssue, {
      values: { routing: { complex_flags: "not-a-list" } },
    });
    expect(tier).toBe("complex");
  });

  it("uses the pre-loaded default-branch catalog and ignores stale local files", async () => {
    mkdirSync(join(dir, ".config"), { recursive: true });
    // Local file omits the security flag; default-branch catalog adds it.
    writeFileSync(
      join(dir, ".config", "change-areas.yaml"),
      "areas:\n  security:\n    paths: ['src/**']\n",
    );
    const defaultBranchCatalog = loadCatalogText(
      "areas:\n  security:\n    paths: ['src/**']\n    tracker:\n      flags: [security]\n",
      "owner/repo@main:.config/change-areas.yaml",
    );
    const values = {
      drive: { change_areas_catalog: ".config/change-areas.yaml" },
      do_item: { agents: { codearea_areas: { "area:security": "security" } } },
      routing: { complex_flags: ["security"] },
    };
    const tier = await derivePickupTier(simpleIssue, {
      values,
      root: dir,
      catalog: defaultBranchCatalog,
    });
    expect(tier).toBe("complex");
  });

  it("fails closed to complex when a declared catalog is unreadable, missing, traversal, or omitted", async () => {
    const base = { routing: { complex_flags: ["security"] } };
    // Pre-loaded null (unreadable on default branch)
    expect(
      await derivePickupTier(simpleIssue, {
        values: {
          ...base,
          drive: { change_areas_catalog: ".config/change-areas.yaml" },
        },
        root: dir,
        catalog: null,
      }),
    ).toBe("complex");
    // Missing root and no pre-loaded catalog
    expect(
      await derivePickupTier(simpleIssue, {
        values: {
          ...base,
          drive: { change_areas_catalog: ".config/change-areas.yaml" },
        },
      }),
    ).toBe("complex");
    // Path traversal, backslash traversal, UNC, or absolute path
    for (const bad of [
      "../outside.yaml",
      "..\\outside.yaml",
      ".config\\..\\outside.yaml",
      "\\\\server\\share\\catalog.yaml",
      "/etc/passwd",
    ]) {
      expect(
        await derivePickupTier(simpleIssue, {
          values: { ...base, drive: { change_areas_catalog: bad } },
          root: dir,
        }),
      ).toBe("complex");
    }
    // Missing file on disk
    expect(
      await derivePickupTier(simpleIssue, {
        values: {
          ...base,
          drive: { change_areas_catalog: ".config/does-not-exist.yaml" },
        },
        root: dir,
      }),
    ).toBe("complex");
  });

  it("validates optional tier on stored launch records", () => {
    expect(optionalLaunchFields({})).toBe(true);
    expect(optionalLaunchFields({ tier: "standard" })).toBe(true);
    expect(optionalLaunchFields({ tier: "extreme" })).toBe(false);
  });

  it("assignPickupTiers fails closed to complex on legacy relaunches, malformed batches, and missing queueIssue", async () => {
    const legacyRelaunch: Action = {
      ...action("pickup"),
      target: "#10",
      relaunch: {
        record: "old-rec",
        workspace: { id: "w1", path: "/tmp/w" },
        head: "abc",
      },
    };
    const badBatch: Action = {
      ...action("pickup"),
      target: "#11",
      evidence: { batchItems: "{not-json" },
    };
    const missingIssue: Action = { ...action("pickup"), target: "#12" };
    await assignPickupTiers([legacyRelaunch, badBatch, missingIssue], [], {}, [
      record("old-rec", "frontier"),
    ]);
    expect(legacyRelaunch.tier).toBe("complex");
    expect(badBatch.tier).toBe("complex");
    expect(missingIssue.tier).toBe("complex");
  });

  it("addProviderNeed intersects accounts[].tiers for ready pickups", () => {
    const read = parseMachineConfigText(
      [
        "credential_command: [op, read, --no-newline]",
        "accounts:",
        "  - name: cheap",
        "    kind: provider",
        "    harness: claude-code",
        "    provider: openrouter",
        "    base_url: https://openrouter.ai/api",
        "    credential: op://Jig/cheap/key",
        "    billing: flat-rate",
        "    tiers: [simple, standard]",
        "  - name: frontier",
        "    vendor: claude",
        "    config_dir: /tmp/frontier",
        "    identity: f@example.com",
        "",
      ].join("\n"),
      "dispatch.yaml",
    );
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const report = { actions: [] } as unknown as RepoReport;
    addProviderNeed(
      report,
      read.value.accounts,
      "o/r",
      ["openrouter"],
      [{ stage: "pickup", tier: "complex" }],
    );
    expect(report.actions.some((a) => a.cause === "no-allowed-provider")).toBe(
      true,
    );
  });
});
