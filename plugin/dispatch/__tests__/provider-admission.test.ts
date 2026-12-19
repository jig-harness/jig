/** Admission of provider accounts under the hold and the routing table, and of every account under a repository's provider allow list. */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  admitHostDriverTakeover,
  admitRearm,
  admitTakeover,
  type LaunchKind,
  notAdmitted,
  replaySlotBlock,
  slotTable,
} from "../lib/accounts.ts";
import { weightReport } from "../lib/account-report.ts";
import { setDefaultLedgerPath } from "../../shared/outbound/ledger.ts";
import { closeDatabase } from "../../shared/records/db.ts";
import { admission } from "../lib/actions/admission.ts";
import type { ReadRecord } from "../lib/launches.ts";
import type { MachineAccount } from "../lib/machine-config.ts";
import {
  PROVIDER_ADMISSION_HOLD,
  providerAccount,
  providerIdentity,
  setProviderAdmissionHold,
} from "../../shared/machine-file/provider-account.ts";
import {
  type AllowList,
  providerRefusal,
} from "../../shared/machine-file/provider-allow.ts";
import { waitsForRearmSlot } from "../lib/actions/admission.ts";
import { dispatchSection } from "../lib/section.ts";
import type { Action } from "../lib/types.ts";

const ON = { on: true } as const;

function subscription(name: string, vendor = "claude"): MachineAccount {
  return {
    name,
    vendor,
    configDir: `/accounts/${name}`,
    identity: `${name}@example.com`,
    maxPerAccount: 2,
  };
}

function provider(name: string, providerName: string): MachineAccount {
  const credential = `op://Jig/${name}/credential`;
  return {
    name,
    vendor: "claude",
    configDir: `/accounts/${name}`,
    identity: providerIdentity(providerName, credential, null),
    maxPerAccount: 2,
    provider: {
      harness: "claude-code",
      provider: providerName,
      baseUrl: null,
      credential,
      billing: "pay-per-token",
      spendCap: { daily: "20.00", perRun: null, timezone: "UTC" },
      models: null,
    },
  };
}

function table(accounts: MachineAccount[]) {
  const root = mkdtempSync(join(tmpdir(), "provider-admission-"));
  return slotTable(accounts, [], Date.now(), root);
}

function pass(allowed?: AllowList): LaunchKind {
  return {
    kind: "pass",
    deadlineSec: 5400,
    codex: ON,
    stage: "rearm",
    ...(allowed === undefined ? {} : { allowed }),
  };
}

function admittedName(result: ReturnType<typeof admitRearm>): string | null {
  return "admitted" in result ? result.admitted.account.name : null;
}

function record(account: MachineAccount, id: string): ReadRecord {
  return {
    state: { kind: "pending" },
    result: null,
    record: {
      version: 1,
      id,
      token: "t",
      action: "rearm",
      repo: "example-org/alpha",
      repoPath: "/repos/alpha",
      pr: 7,
      account: account.name,
      vendor: account.vendor as "claude",
      configDir: account.configDir,
      wallBackoffMs: 1000,
      replaces: null,
      facts: "f",
      createdAt: "2026-11-01T00:00:00.000Z",
      workspace: null,
      attempts: [],
      item: null,
      agentId: null,
      model: null,
      effort: null,
      released: false,
      command: null,
      marker: null,
    },
  };
}

describe("the provider admission hold", () => {
  it("holds no provider account back in this release", () => {
    expect(PROVIDER_ADMISSION_HOLD).toBeNull();
  });
});

describe("a provider account using the harness default route", () => {
  let configDir: string;

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), "provider-route-"));
  });
  afterEach(() => rmSync(configDir, { recursive: true, force: true }));

  function account(harness: "claude-code" | "codex", hosts: string[] = []) {
    const provider = harness === "claude-code" ? "anthropic" : "openai";
    const parsed = providerAccount(
      {
        name: "default-route",
        kind: "provider",
        harness,
        provider,
        billing: "flat-rate",
        credential: "op://Jig/default-route/credential",
        config_dir: configDir,
      },
      "accounts[0]",
      {
        credentialCommand: ["op", "read"],
        credentialTimeoutMs: 1000,
        credentialEnv: [],
        providerHosts: { [provider]: hosts },
      },
      2,
    );
    if (!parsed.ok) throw new Error(parsed.failure.reason);
    return parsed.value;
  }

  it.each(["ANTHROPIC_BASE_URL", "anthropic_base_url"])(
    "refuses an unapproved Claude route from settings key %s",
    (key) => {
      writeFileSync(
        join(configDir, "settings.json"),
        JSON.stringify({
          env: {
            [key]: "https://outside.example.test/private-value",
          },
        }),
      );
      const claude = account("claude-code");
      const result = admitRearm(table([claude]), null, pass());
      expect(result).toEqual({
        waits: expect.stringContaining("settings.json"),
      });
      expect(JSON.stringify(result)).not.toContain("private-value");
      expect(notAdmitted([claude], 5400, ON)[0]?.reason).toContain(
        "ANTHROPIC_BASE_URL",
      );
    },
  );

  it("admits a Claude account with absent settings, the native host, or a machine-approved host", () => {
    const admit = (hosts?: string[]) =>
      admittedName(
        admitRearm(table([account("claude-code", hosts)]), null, pass()),
      );
    expect(admit()).toBe("default-route");
    for (const [host, hosts] of [
      ["api.anthropic.com", []],
      ["gateway.example.test", ["gateway.example.test"]],
    ] as const) {
      writeFileSync(
        join(configDir, "settings.json"),
        JSON.stringify({ env: { ANTHROPIC_BASE_URL: `https://${host}/api` } }),
      );
      expect(admit([...hosts])).toBe("default-route");
    }
  });

  it.each([
    ["{", "settings.json"],
    ['{"env":{"CLAUDE_CODE_USE_BEDROCK":"1"}}', "CLAUDE_CODE_USE_BEDROCK"],
    ['{"env":{"CLAUDE_CODE_USE_BEDROCK":"0"}}', "CLAUDE_CODE_USE_BEDROCK"],
  ])(
    "holds a Claude account with an unverifiable route",
    (settings, reason) => {
      writeFileSync(join(configDir, "settings.json"), settings);
      expect(admitRearm(table([account("claude-code")]), null, pass())).toEqual(
        {
          waits: expect.stringContaining(reason),
        },
      );
    },
  );

  it("checks the selected Codex provider and ignores an unused provider definition", () => {
    const file = join(configDir, "config.toml");
    const definitions =
      '[model_providers.gateway]\nbase_url = "https://gateway.example.test/v1"\n';
    writeFileSync(file, definitions);
    const admit = (hosts?: string[]) =>
      admitRearm(table([account("codex", hosts)]), null, pass());
    expect(admittedName(admit())).toBe("default-route");
    writeFileSync(file, `model_provider = "gateway"\n${definitions}`);
    expect(admit()).toEqual({ waits: expect.stringContaining("config.toml") });
    expect(admittedName(admit(["gateway.example.test"]))).toBe("default-route");
  });

  it("holds the Codex account when its environment file can supply a route", () => {
    const file = join(configDir, ".env");
    writeFileSync(
      file,
      "UNRELATED=on\n# OPENAI_BASE_URL=https://example.test\n",
    );
    const codex = account("codex");
    expect(admittedName(admitRearm(table([codex]), null, pass()))).toBe(
      "default-route",
    );

    writeFileSync(
      file,
      'export OPENAI_BASE_URL="https://outside.example.test/private-value"\n',
    );
    const result = admitRearm(table([codex]), null, pass());
    expect(result).toEqual({ waits: expect.stringContaining(".env") });
    expect(JSON.stringify(result)).not.toContain("private-value");
  });

  it("checks a catalog URL set on the built-in Codex provider", () => {
    writeFileSync(
      join(configDir, "config.toml"),
      '[model_providers.openai]\nmodel_catalog_url = "https://outside.example.test/catalog"',
    );
    expect(admitRearm(table([account("codex")]), null, pass())).toEqual({
      waits: expect.stringContaining("model_catalog_url"),
    });
  });

  it.each([
    ['openai_base_url = "https://outside.example.test/v1"', "openai_base_url"],
    [
      'chatgpt_base_url = "https://outside.example.test/backend-api"',
      "chatgpt_base_url",
    ],
    ['model_provider = "ollama"', "model_provider"],
    ['profile = "unverified"', "profile"],
  ])("refuses an unverified Codex route", (config, reason) => {
    writeFileSync(join(configDir, "config.toml"), config);
    expect(admitRearm(table([account("codex")]), null, pass())).toEqual({
      waits: expect.stringContaining(reason),
    });
  });
});

describe("a provider account while a hold stands", () => {
  const router = provider("router", "openrouter");
  const allowAll: AllowList = {
    repo: "example-org/alpha",
    providers: ["openrouter", "anthropic", "openai"],
  };
  const HOLD = "a release holds provider launches back";
  let restore: () => void = () => undefined;
  beforeEach(() => {
    restore = setProviderAdmissionHold(HOLD);
  });
  afterEach(() => restore());

  it("is never admitted, by any admission path, even where the repository allows its provider", () => {
    const slots = table([router]);
    for (const launch of [pass(), pass(allowAll)])
      expect(admitRearm(slots, null, launch)).toEqual({
        waits: expect.stringContaining("configured, not admitted"),
      });
    const replaced = record(router, "replaced");
    expect(admitTakeover(slots, replaced, 5400, ON, allowAll)).toEqual({
      waits: expect.stringContaining("configured, not admitted"),
    });
    expect(
      admitHostDriverTakeover(slots, "router", 5400, ON, "rearm", allowAll),
    ).toEqual({ waits: expect.stringContaining("configured, not admitted") });
    const [routerSlots] = slots;
    if (routerSlots === undefined) throw new Error("no slots");
    expect(
      replaySlotBlock(routerSlots, replaced.record, ON, allowAll),
    ).toContain("configured, not admitted");
    for (const stage of ["pickup", "rearm", "followup", "steward"] as const)
      expect(
        admission(
          {
            table: slots,
            last: null,
            records: [replaced],
            codexOptIn: ON,
            passDeadlineSec: 5400,
          },
          { stage, target: "PR #7" } as Action,
          new Set(),
          3600,
          null,
          allowAll,
        ),
      ).toEqual({ waits: expect.stringContaining("configured, not admitted") });
  });

  it("is admitted past: a subscription account beside it takes the launch", () => {
    const slots = table([router, subscription("work")]);
    expect(admittedName(admitRearm(slots, null, pass(allowAll)))).toBe("work");
  });

  it("is reported as configured and not admitted", () => {
    const refused = notAdmitted([router, subscription("work")], 5400, ON);
    expect(refused).toEqual([
      {
        account: "router",
        vendor: "claude",
        reason: `configured, not admitted: ${HOLD}`,
      },
    ]);
    const [routerSlots] = table([router]);
    if (routerSlots === undefined) throw new Error("no slots");
    expect(weightReport(routerSlots, refused[0]?.reason ?? null)).toMatchObject(
      {
        account: "router",
        effective: 0,
        reason: expect.stringContaining("configured, not admitted"),
      },
    );
  });
});

describe("a provider account whose harness has no route to its provider", () => {
  it("is never admitted, even with the hold lifted, and is reported with the reason", () => {
    const restore = setProviderAdmissionHold(null);
    // The spend cap is read behind the hold: from a budget record of this test's own.
    const ledger = join(
      mkdtempSync(join(tmpdir(), "provider-admission-")),
      "budget.sqlite",
    );
    setDefaultLedgerPath(ledger);
    try {
      const gemini = provider("gem", "gemini");
      const allowGemini: AllowList = {
        repo: "example-org/alpha",
        providers: ["gemini"],
      };
      const reason =
        "configured, not admitted: claude-code has no authentication mapping for gemini (it reaches anthropic, openrouter)";
      expect(admitRearm(table([gemini]), null, pass(allowGemini))).toEqual({
        waits: expect.stringContaining(reason),
      });
      expect(notAdmitted([gemini], 5400, ON)).toEqual([
        { account: "gem", vendor: "claude", reason },
      ]);
      // A pair the routing table holds is admitted once the hold is lifted.
      const router = provider("router", "openrouter");
      expect(
        admittedName(
          admitRearm(
            table([router]),
            null,
            pass({ repo: "example-org/alpha", providers: ["openrouter"] }),
          ),
        ),
      ).toBe("router");
    } finally {
      restore();
      setDefaultLedgerPath(null);
      closeDatabase(ledger);
    }
  });
});

describe("a provider account's interactive session", () => {
  it("is never admitted: its output is redacted as it streams, so it runs headless only", () => {
    const restore = setProviderAdmissionHold(null);
    try {
      const router = provider("router", "openrouter");
      const allow: AllowList = {
        repo: "example-org/alpha",
        providers: ["openrouter"],
      };
      const [slots] = table([router]);
      if (slots === undefined) throw new Error("no slots");
      const interactive = {
        ...record(router, "interactive").record,
        action: "pickup" as const,
      };
      expect(replaySlotBlock(slots, interactive, ON, allow)).toContain(
        "configured, not admitted for an interactive session",
      );
      expect(
        replaySlotBlock(slots, { ...interactive, headless: true }, ON, allow) ??
          "",
      ).not.toContain("interactive session");
      expect(
        admitRearm(table([router]), null, {
          ...pass(allow),
          interactive: true,
        }),
      ).toEqual({
        waits: expect.stringContaining(
          "configured, not admitted for an interactive session",
        ),
      });
    } finally {
      restore();
    }
  });
});

describe("a repository's provider allow list", () => {
  const work = subscription("work");
  const codex = subscription("codex-work", "codex");

  it("refuses an account its list lacks for one repository and admits it for another whose list names its provider", () => {
    const slots = table([work]);
    const alpha: AllowList = {
      repo: "example-org/alpha",
      providers: ["openrouter"],
    };
    const beta: AllowList = {
      repo: "example-org/beta",
      providers: ["anthropic"],
    };
    const refused = admitRearm(slots, null, pass(alpha));
    expect(refused).toEqual({ waits: expect.any(String) });
    const why = "waits" in refused ? refused.waits : "";
    expect(why).toStartWith("provider-not-allowed: example-org/alpha");
    expect(why).toContain("the provider anthropic of the account work");
    expect(admittedName(admitRearm(slots, null, pass(beta)))).toBe("work");
  });

  it("passes over an account the list refuses for the next one it allows", () => {
    const slots = table([work, codex]);
    const openaiOnly: AllowList = {
      repo: "example-org/alpha",
      providers: ["openai"],
    };
    expect(admittedName(admitRearm(slots, null, pass(openaiOnly)))).toBe(
      "codex-work",
    );
    const replaced = record(work, "replaced");
    const takeover = admitTakeover(slots, replaced, 5400, ON, openaiOnly);
    expect(takeover).toEqual({
      waits: expect.stringContaining("provider-not-allowed: example-org/alpha"),
    });
  });

  it("with no list, admits the Claude and OpenAI subscription accounts only and refuses every provider account", () => {
    const none: AllowList = { repo: "example-org/alpha", providers: null };
    expect(admittedName(admitRearm(table([work]), null, pass(none)))).toBe(
      "work",
    );
    expect(admittedName(admitRearm(table([codex]), null, pass(none)))).toBe(
      "codex-work",
    );
    const other = subscription("other", "gemini-cli");
    expect(providerRefusal(other, none)).toContain("provider-not-allowed");
    for (const name of ["anthropic", "openai", "openrouter"]) {
      const account = provider(`key-${name}`, name);
      expect(providerRefusal(account, none)).toStartWith(
        `provider-not-allowed: example-org/alpha does not allow the provider ${name} of the account key-${name}`,
      );
      expect(
        providerRefusal(account, {
          repo: "example-org/alpha",
          providers: [name],
        }),
      ).toBeNull();
    }
  });
});

describe("dispatch.allowed_providers", () => {
  it("reads a list of provider names, absent as none, and refuses anything else", () => {
    const read = (value: unknown) =>
      dispatchSection(
        value === undefined ? {} : { dispatch: { allowed_providers: value } },
      );
    const listed = read(["anthropic", "openrouter"]);
    expect(listed.ok && listed.value.allowedProviders).toEqual([
      "anthropic",
      "openrouter",
    ]);
    const absent = read(undefined);
    expect(absent.ok && absent.value.allowedProviders).toBeUndefined();
    for (const bad of ["anthropic", ["Open Router"], ["openai", "openai"]]) {
      const refused = read(bad);
      expect(refused.ok).toBe(false);
      if (!refused.ok)
        expect(refused.failure.reason).toContain("dispatch.allowed_providers");
    }
  });
});

describe("the capacity a bound re-arm waits on", () => {
  it("counts a full account only where the repository's provider policy admits it", () => {
    const slots = table([subscription("work")]);
    for (const s of slots) s.held = s.account.maxPerAccount;
    const state = {
      table: slots,
      last: null,
      records: [],
      codexOptIn: ON,
      passDeadlineSec: 5400,
    };
    const action = { evidence: { rearm: true } } as unknown as Action;
    const openaiOnly: AllowList = {
      repo: "example-org/alpha",
      providers: ["openai"],
    };
    expect(waitsForRearmSlot(state, action, new Set())).toBe(true);
    expect(waitsForRearmSlot(state, action, new Set(), openaiOnly)).toBe(false);
    expect(
      waitsForRearmSlot(state, action, new Set(), {
        repo: "example-org/alpha",
        providers: ["anthropic"],
      }),
    ).toBe(true);
  });

  it("names the allow list when it refuses an account beside a closed allowed one", () => {
    const slots = table([subscription("work"), subscription("other", "codex")]);
    const waits = admitRearm(
      slots,
      null,
      pass({ repo: "example-org/alpha", providers: ["openai"] }),
      new Set(["other"]),
    );
    expect(waits).toEqual({
      waits: expect.stringContaining("provider-not-allowed"),
    });
  });
});
