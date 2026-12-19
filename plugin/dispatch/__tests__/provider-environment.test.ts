/** A launch's environment for each kind of account, side by side. */
import { describe, expect, it } from "bun:test";
import {
  passEnvironment,
  providerLaunchOf,
  providerPassEnvironment,
} from "../lib/accounts.ts";
import type { MachineAccount } from "../lib/machine-config.ts";
import { providerIdentity } from "../../shared/machine-file/provider-account.ts";
import {
  PROVIDER_KEYS,
  ROUTING_PREFIXES,
} from "../../shared/machine-file/provider-environment.ts";
import { processEnvironment } from "../lib/runtime/process-environment.ts";

/** The host's environment as a tick sees it: its own settings, and every provider's key. */
const HOST = {
  HOME: "/home/me",
  PATH: "/usr/bin:/bin",
  LANG: "C.UTF-8",
  GH_TOKEN: "forge-fixture",
  LINEAR_API_KEY: "tracker-fixture",
  CLAUDE_CODE_OAUTH_TOKEN: "host-oauth",
  ANTHROPIC_API_KEY: "host-anthropic",
  OPENAI_API_KEY: "host-openai",
  ANTHROPIC_AUTH_TOKEN: "host-auth-token",
  ANTHROPIC_BASE_URL: "https://elsewhere.example.test",
  ANTHROPIC_CUSTOM_HEADERS: "X-Route: elsewhere",
  ANTHROPIC_BEDROCK_BASE_URL: "https://bedrock.example.test",
  OPENAI_BASE_URL: "https://elsewhere.example.test/v1",
  CLAUDE_CODE_USE_BEDROCK: "1",
  CLAUDE_CODE_SKIP_BEDROCK_AUTH: "1",
  AWS_BEARER_TOKEN_BEDROCK: "host-bedrock",
  OPENROUTER_API_KEY: "host-openrouter",
  GEMINI_API_KEY: "host-gemini",
  GOOGLE_API_KEY: "host-google",
  CODEX_API_KEY: "host-codex",
  CLAUDE_CONFIG_DIR: "/home/me/.claude",
  CODEX_HOME: "/home/me/.codex",
  CLAUDECODE: "1",
  CODEX_SANDBOX: "seatbelt",
};

/** The subscription account's environment as the dispatcher built it before provider accounts, less the routing namespace. */
function previousPassEnvironment(
  base: Record<string, string | undefined>,
  account: { vendor: "claude" | "codex"; configDir: string },
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base))
    if (value !== undefined) env[key] = value;
  for (const name of [
    "CLAUDE_CODE_OAUTH_TOKEN",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "OPENROUTER_API_KEY",
  ])
    delete env[name];
  for (const name of Object.keys(env))
    if (name === "CLAUDECODE" || name.startsWith("CODEX_")) delete env[name];
  for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME"]) delete env[name];
  for (const name of Object.keys(env))
    if (
      /^(ANTHROPIC_|OPENAI_|AZURE_OPENAI_|CLAUDE_CODE_USE_|CLAUDE_CODE_SKIP_)/.test(
        name,
      ) ||
      name === "AWS_BEARER_TOKEN_BEDROCK"
    )
      delete env[name];
  env[account.vendor === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME"] =
    account.configDir;
  return env;
}

/** An account of a vendor a launch runs. */
type Account = MachineAccount & { vendor: "claude" | "codex" };

const SUBSCRIPTION: Account = {
  name: "work",
  vendor: "claude",
  configDir: "/home/me/.claude-work",
  identity: "me@example.com",
  maxPerAccount: 2,
};

const PROVIDER: Account = {
  name: "router",
  vendor: "claude",
  configDir: "/home/me/.local/state/jig/harness/router",
  identity: providerIdentity(
    "openrouter",
    "op://Jig/router/credential",
    "https://openrouter.ai/api",
  ),
  maxPerAccount: 2,
  provider: {
    harness: "claude-code",
    provider: "openrouter",
    baseUrl: "https://openrouter.ai/api",
    credential: "op://Jig/router/credential",
    billing: "pay-per-token",
    spendCap: { daily: "20.00", perRun: null, timezone: "UTC" },
    models: null,
  },
};

/** The provider keys and routing variables `env` holds, by name. */
function providerKeys(env: Record<string, string>): Record<string, string> {
  const names = new Set(PROVIDER_KEYS.map((n) => n.toUpperCase()));
  return Object.fromEntries(
    Object.entries(env).filter(
      ([name]) =>
        names.has(name.toUpperCase()) ||
        ROUTING_PREFIXES.some((prefix) =>
          name.toUpperCase().startsWith(prefix),
        ),
    ),
  );
}

describe("a launch's environment", () => {
  it("carries nothing of the routing namespace for a subscription account, and only its own route for a provider account", () => {
    const subscription = passEnvironment(HOST, SUBSCRIPTION, []);
    const launch = providerLaunchOf(PROVIDER);
    expect(launch).toBeDefined();
    if (launch === undefined) return;
    const provider = providerPassEnvironment(
      HOST,
      PROVIDER,
      launch,
      "resolved-router-key",
      [],
    );
    expect(subscription).toEqual(previousPassEnvironment(HOST, SUBSCRIPTION));
    // A subscription account's pass reaches its vendor's own endpoint: no host endpoint, token, header, cloud switch or registered harness credential reaches it.
    expect(providerKeys(subscription)).toEqual({
      GEMINI_API_KEY: "host-gemini",
      GOOGLE_API_KEY: "host-google",
    });
    // OpenRouter on Claude Code: a bearer token, with the API key empty.
    expect(providerKeys(provider)).toEqual({
      ANTHROPIC_AUTH_TOKEN: "resolved-router-key",
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_BASE_URL: "https://openrouter.ai/api",
      JIG_PROVIDER_IDENTITY: PROVIDER.identity,
      JIG_SECRET_VARIABLES: "ANTHROPIC_AUTH_TOKEN",
    });
    // Everything that is no provider's key is as the subscription account's pass has it.
    const rest = (env: Record<string, string>) =>
      Object.fromEntries(
        Object.entries(env).filter(([name]) => !(name in providerKeys(env))),
      );
    expect(rest(provider)).toEqual({
      ...rest(subscription),
      CLAUDE_CONFIG_DIR: PROVIDER.configDir,
    });
  });

  it("gives an Anthropic provider account on Claude Code its key as the API key", () => {
    const anthropic: Account = {
      ...PROVIDER,
      provider: {
        ...(PROVIDER.provider as NonNullable<MachineAccount["provider"]>),
        provider: "anthropic",
        baseUrl: null,
      },
    };
    const launch = providerLaunchOf(anthropic);
    if (launch === undefined) throw new Error("no provider launch");
    expect(
      providerKeys(
        providerPassEnvironment(HOST, anthropic, launch, "resolved", []),
      ),
    ).toEqual({
      ANTHROPIC_API_KEY: "resolved",
      JIG_PROVIDER_IDENTITY: anthropic.identity,
      JIG_SECRET_VARIABLES: "ANTHROPIC_API_KEY",
    });
  });

  it("gives a pair the routing table lacks no credential at all", () => {
    const gemini: Account = {
      ...PROVIDER,
      provider: {
        ...(PROVIDER.provider as NonNullable<MachineAccount["provider"]>),
        provider: "gemini",
      },
    };
    const launch = providerLaunchOf(gemini);
    if (launch === undefined) throw new Error("no provider launch");
    expect(
      providerKeys(
        providerPassEnvironment(HOST, gemini, launch, "resolved", []),
      ),
    ).toEqual({ JIG_PROVIDER_IDENTITY: gemini.identity });
  });

  it("gives a Codex provider account its key under OpenAI's names", () => {
    const codex: Account = {
      ...PROVIDER,
      vendor: "codex",
      provider: {
        ...(PROVIDER.provider as NonNullable<MachineAccount["provider"]>),
        harness: "codex",
        provider: "openai",
        baseUrl: null,
      },
    };
    const launch = providerLaunchOf(codex);
    if (launch === undefined) throw new Error("no provider launch");
    const env = providerPassEnvironment(
      HOST,
      { vendor: "codex", configDir: codex.configDir },
      launch,
      "resolved",
      [],
    );
    expect(providerKeys(env)).toEqual({
      OPENAI_API_KEY: "resolved",
      JIG_PROVIDER_IDENTITY: codex.identity,
      JIG_SECRET_VARIABLES: "OPENAI_API_KEY",
    });
    expect(env.CODEX_HOME).toBe(codex.configDir);
    expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
  });

  it("removes a credential or directory variable whatever its letter case", () => {
    const mixed = {
      PATH: "/usr/bin",
      Anthropic_Api_Key: "mixed-anthropic",
      openai_api_key: "mixed-openai",
      Claude_Code_OAuth_Token: "mixed-oauth",
      claude_config_dir: "/another",
      Codex_Home: "/another-codex",
      Anthropic_Base_Url: "https://elsewhere.example.test",
    };
    expect(passEnvironment(mixed, SUBSCRIPTION, [])).toEqual({
      PATH: "/usr/bin",
      CLAUDE_CONFIG_DIR: SUBSCRIPTION.configDir,
    });
    const launch = providerLaunchOf(PROVIDER);
    if (launch === undefined) throw new Error("no provider launch");
    expect(
      providerPassEnvironment(
        { ...mixed, OpenRouter_Api_Key: "mixed-router" },
        PROVIDER,
        launch,
        null,
        [],
      ),
    ).toEqual({
      PATH: "/usr/bin",
      CLAUDE_CONFIG_DIR: PROVIDER.configDir,
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_BASE_URL: "https://openrouter.ai/api",
      JIG_PROVIDER_IDENTITY: PROVIDER.identity,
    });
  });

  it("drops, in the process runtime, a routing variable env_keep keeps for any pass, and a provider key it keeps for a subscription account's", () => {
    const settings = {
      path: "/installed/bin",
      envKeep: [
        "GEMINI_API_KEY",
        "GH_TOKEN",
        "ANTHROPIC_BASE_URL",
        "ANTHROPIC_CUSTOM_HEADERS",
        "CLAUDE_CODE_USE_BEDROCK",
      ],
    };
    const subscription = processEnvironment(
      HOST,
      settings,
      SUBSCRIPTION,
      "record-1",
    );
    expect(subscription.GEMINI_API_KEY).toBe("host-gemini");
    expect(subscription.GH_TOKEN).toBe("forge-fixture");
    expect(providerKeys({ ...subscription })).toEqual({
      GEMINI_API_KEY: "host-gemini",
    });
    const provider = processEnvironment(
      HOST,
      settings,
      PROVIDER,
      "record-2",
      providerLaunchOf(PROVIDER),
    );
    expect({ ...provider }).toEqual({
      HOME: "/home/me",
      LANG: "C.UTF-8",
      PATH: "/installed/bin",
      GH_TOKEN: "forge-fixture",
      CLAUDE_CONFIG_DIR: PROVIDER.configDir,
      JIG_LAUNCH: "record-2",
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_BASE_URL: "https://openrouter.ai/api",
      JIG_PROVIDER_IDENTITY: PROVIDER.identity,
    });
  });

  it("strips ambient Claude Code context-window overrides and emits the provider account's declared window", () => {
    const ambient = {
      PATH: "/usr/bin",
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "999999",
      claude_code_disable_1m_context: "1",
      JIG_PROVIDER_MODEL: "ambient/model",
    };

    const sub = passEnvironment(ambient, SUBSCRIPTION, []);
    expect(sub.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBeUndefined();
    expect(sub.CLAUDE_CODE_DISABLE_1M_CONTEXT).toBeUndefined();
    expect(sub.claude_code_disable_1m_context).toBeUndefined();
    expect(sub.JIG_PROVIDER_MODEL).toBeUndefined();

    const defaultLaunch = providerLaunchOf(PROVIDER);
    if (defaultLaunch === undefined) throw new Error("no provider launch");
    const unconfigured = providerPassEnvironment(
      ambient,
      PROVIDER,
      defaultLaunch,
      null,
      [],
    );
    expect(unconfigured.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBeUndefined();
    expect(unconfigured.CLAUDE_CODE_DISABLE_1M_CONTEXT).toBeUndefined();
    expect(unconfigured.JIG_PROVIDER_MODEL).toBeUndefined();

    const baseProvider = PROVIDER.provider;
    if (baseProvider === undefined) throw new Error("no provider fixture");
    const windowedAccount: Account = {
      ...PROVIDER,
      provider: {
        ...baseProvider,
        model: "gateway/custom-model",
        contextWindow: 200000,
      },
    };
    const windowedLaunch = providerLaunchOf(windowedAccount);
    if (windowedLaunch === undefined) throw new Error("no provider launch");
    const windowed = providerPassEnvironment(
      ambient,
      windowedAccount,
      windowedLaunch,
      "secret-key",
      [],
    );
    expect(windowed.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe("200000");
    expect(windowed.CLAUDE_CODE_DISABLE_1M_CONTEXT).toBeUndefined();
    expect(windowed.JIG_PROVIDER_MODEL).toBe("gateway/custom-model");

    const oneMSuffixAccount: Account = {
      ...PROVIDER,
      provider: {
        ...baseProvider,
        model: "gateway/custom-model[1m]",
        contextWindow: 400000,
      },
    };
    const oneMLaunch = providerLaunchOf(oneMSuffixAccount);
    if (oneMLaunch === undefined) throw new Error("no provider launch");
    const oneM = providerPassEnvironment(
      ambient,
      oneMSuffixAccount,
      oneMLaunch,
      "secret-key",
      [],
    );
    expect(oneM.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe("400000");
    expect(oneM.CLAUDE_CODE_DISABLE_1M_CONTEXT).toBe("1");

    const fullOneMAccount: Account = {
      ...PROVIDER,
      provider: {
        ...baseProvider,
        model: "gateway/custom-model[1m]",
        contextWindow: 1_000_000,
      },
    };
    const fullOneMLaunch = providerLaunchOf(fullOneMAccount);
    if (fullOneMLaunch === undefined) throw new Error("no provider launch");
    const fullOneM = providerPassEnvironment(
      ambient,
      fullOneMAccount,
      fullOneMLaunch,
      "secret-key",
      [],
    );
    expect(fullOneM.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe("1000000");
    expect(fullOneM.CLAUDE_CODE_DISABLE_1M_CONTEXT).toBeUndefined();

    const proc = processEnvironment(
      { ...HOST, ...ambient },
      {
        path: "/installed/bin",
        envKeep: ["CLAUDE_CODE_MAX_CONTEXT_TOKENS"],
      },
      windowedAccount,
      "record-3",
      windowedLaunch,
    );
    expect(proc.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe("200000");
  });
});
