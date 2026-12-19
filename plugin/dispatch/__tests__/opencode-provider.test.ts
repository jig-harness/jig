/**
 * OpenCode as a provider account's harness: the accounts the machine file
 * accepts for it, what its launch carries and removes, its admission under a
 * repository's provider allow list, and the sessions its account's directory
 * keeps.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";
import { delimiter, dirname, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { openCodeUsageCollector } from "../../shared/agent-harness/opencode-events.ts";
import { withAccountDirectory } from "../../shared/agent-harness/index.ts";
import {
  OPENCODE_CONFIG_CONTENT,
  opencode,
} from "../../shared/agent-harness/opencode.ts";
import { SECRET_VARIABLES } from "../../shared/credentials.ts";
import {
  admitRearm,
  type LaunchKind,
  passEnvironment,
  providerLaunchOf,
  providerPassEnvironment,
  slotTable,
} from "../lib/accounts.ts";
import type { MachineAccount } from "../lib/machine-config.ts";
import { machineAccounts } from "../../shared/machine-file/accounts.ts";
import {
  type CredentialSettings,
  credentialSettings,
  providerAccount,
  providerHold,
} from "../../shared/machine-file/provider-account.ts";
import type { AllowList } from "../../shared/machine-file/provider-allow.ts";
import {
  claimAccountDirectory,
  materializeProviderPinFiles,
  mirrorHostFiles,
  removeLaunchTranscripts,
  sweepProviderTranscripts,
} from "../lib/provider-transcripts.ts";
import { stampProvider } from "../lib/provider-launch.ts";
import { stageCommand } from "../run.ts";
import { record } from "./line-fixtures.ts";
import { processEnvironment } from "../lib/runtime/process-environment.ts";
import { closeLaunch, holdCredential } from "../lib/provider-held.ts";
import {
  readOpenCodeDiagnostic,
  writeOpenCodeDiagnostic,
} from "../lib/opencode-diagnostic.ts";
import { pruneTranscriptCopies, runDir } from "../lib/transcript-copy.ts";
import { closeStateDb } from "../lib/state.ts";
import { causeMembers, unreportedRuns } from "../lib/steward-causes.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    closeStateDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});
function temp(): string {
  const root = mkdtempSync(join(tmpdir(), "opencode-provider-"));
  roots.push(root);
  return root;
}

function settings(): CredentialSettings {
  const read = credentialSettings({
    credential_command: ["op", "read", "--no-newline"],
  });
  if (!read.ok) throw new Error(read.failure.reason);
  return read.value;
}

const MELIOUS = {
  name: "eu",
  kind: "provider",
  harness: "opencode",
  provider: "melious",
  base_url: "https://api.melious.ai/v1",
  credential: "op://Jig/melious/credential",
  billing: "flat-rate",
};

const GO = {
  name: "go",
  kind: "provider",
  harness: "opencode",
  provider: "opencode-go",
  base_url: "https://opencode.ai/inference/go/openai/v1",
  credential: "op://Jig/opencode-go/credential",
  billing: "flat-rate",
};

function parsed(entry: Record<string, unknown>, configDir?: string) {
  return providerAccount(
    configDir === undefined ? entry : { ...entry, config_dir: configDir },
    "accounts[0]",
    settings(),
    2,
  );
}

function account(
  entry: Record<string, unknown>,
  configDir?: string,
): MachineAccount {
  const read = parsed(entry, configDir);
  if (!read.ok) throw new Error(read.failure.reason);
  return read.value;
}

describe("an OpenCode provider account in the machine file", () => {
  it("loads flat-rate Melious and OpenCode Go accounts on their own hosts, routed and admitted", () => {
    for (const entry of [MELIOUS, GO]) {
      const read = account(entry);
      expect(read.vendor).toBe("opencode");
      expect(read.provider).toMatchObject({
        harness: "opencode",
        provider: entry.provider,
        billing: "flat-rate",
        spendCap: null,
      });
      expect(providerHold(read)).toBeNull();
    }
  });

  it("loads an account's default model, with or without a variant", () => {
    for (const [entry, model] of [
      [MELIOUS, "melious/kimi-k3"],
      [GO, "opencode-go/kimi-k3.1-pro#high"],
    ] as const)
      expect(account({ ...entry, model }).provider?.model).toBe(model);
  });

  it("rejects malformed or cross-provider default models at load time", () => {
    for (const model of [
      null,
      "",
      " ",
      "melious /kimi-k3",
      " melious/kimi-k3",
      "kimi-k3",
      "melious/",
      "melious//kimi",
      "melious/kimi-k3#",
      "melious/kimi-k3#high#low",
    ]) {
      const read = parsed({ ...MELIOUS, model });
      expect(read).toMatchObject({
        ok: false,
        failure: { reason: expect.stringContaining(".model") },
      });
    }
    expect(parsed({ ...MELIOUS, model: "opencode-go/kimi-k3" })).toMatchObject({
      ok: false,
      failure: {
        reason: expect.stringContaining("must match provider melious"),
      },
    });
  });

  it("names its base URL, on its provider's own host unless provider_hosts adds one", () => {
    const { base_url: _, ...bare } = MELIOUS;
    const missing = parsed(bare);
    expect(missing.ok).toBe(false);
    if (!missing.ok)
      expect(missing.failure.reason).toContain(
        "base_url is required on opencode",
      );
    const elsewhere = parsed({
      ...GO,
      base_url: "https://proxy.example.test/v1",
    });
    expect(elsewhere.ok).toBe(false);
    if (!elsewhere.ok)
      expect(elsewhere.failure.reason).toContain(
        "names the host proxy.example.test, which is not opencode-go's own API",
      );
  });

  it("has no route to a provider its catalog pairing lacks", () => {
    const anthropic = account({
      ...MELIOUS,
      provider: "anthropic",
      base_url: "https://api.anthropic.com",
    });
    expect(providerHold(anthropic)).toContain(
      "opencode has no authentication mapping for anthropic",
    );
  });

  it("is never a subscription: OpenCode runs only under a provider account", () => {
    const read = machineAccounts(
      [{ name: "mine", vendor: "opencode", config_dir: "/a", identity: "me" }],
      settings(),
      2,
    );
    expect(read.ok).toBe(false);
    if (!read.ok)
      expect(read.failure.reason).toContain(
        "opencode runs only under a provider account",
      );
  });
});

it.each(["orca", "process"] as const)(
  "keeps the %s runtime's Bun identity and tracker probes outside unclaimed OpenCode directories",
  (runtime) => {
    const root = temp();
    const identity = account(MELIOUS, join(root, "identity"));
    const tracker = account(MELIOUS, join(root, "tracker"));
    writeFakeProgram(
      join(root, "gh"),
      `#!/bin/sh
set -eu
state_dir="\${XDG_STATE_HOME:-$HOME/.local/state}/gh"
mkdir -p "$state_dir"
echo fixture > "$state_dir/device-id"
echo '{"data":{"repository":{"id":"fixture-repo"}}}'
`,
    );
    const run = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "--eval",
        `
          import { checkIdentity } from "../lib/accounts.ts";
          import { newPreflight } from "../lib/preflight.ts";
          import { report } from "./line-fixtures.ts";
          const identity = ${JSON.stringify(identity)};
          const tracker = ${JSON.stringify(tracker)};
          const runtime = ${JSON.stringify(runtime)};
          const envKeep = ["JIG_FORGE_BUDGET"];
          const settings = runtime === "process" ? { envKeep } : undefined;
          const preflight = newPreflight({ runtime, process: { envKeep } });
          const target = {
            slug: "example-org/web",
            tracker: "github:example-org/web",
            path: process.env.HOME,
            values: {},
            report: report(),
          };
          console.log(JSON.stringify(await checkIdentity(identity, 15, settings, [])));
          console.log(JSON.stringify(await preflight.probe(tracker, target, 15)));
        `,
      ],
      {
        cwd: import.meta.dir,
        env: {
          HOME: root,
          PATH: [root, process.env.PATH].join(delimiter),
          JIG_FORGE_BUDGET: "off",
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 35_000,
      },
    );
    expectSpawnExit(run, 0, "OpenCode dispatch probes");
    expect(
      run.stdout
        .toString()
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    ).toEqual([{ ok: true }, { ok: true }]);
    expect(existsSync(join(root, ".local", "state", "gh", "device-id"))).toBe(
      true,
    );
    expect(existsSync(identity.configDir)).toBe(false);
    expect(existsSync(tracker.configDir)).toBe(false);
  },
  40_000,
);

describe("an OpenCode provider account's stage model", () => {
  for (const [entry, model] of [
    [MELIOUS, "melious/kimi-k3#high"],
    [GO, "opencode-go/kimi-k3.1-pro"],
  ] as const) {
    it(`stamps the ${entry.provider} default in the dispatched rearm command`, () => {
      const admitted = account({ ...entry, model });
      const { record: launch } = record({
        account: admitted.name,
        vendor: admitted.vendor,
        configDir: admitted.configDir,
        // An existing routing choice for the other provider must not leak
        // into the OpenCode command on this account.
        model:
          entry.provider === "melious"
            ? "opencode-go/shared"
            : "melious/shared",
      });
      stampProvider(launch, admitted);
      const stage = stageCommand(launch);
      const pass = stage.argv.slice(stage.argv.indexOf("--") + 1);
      expect(pass.slice(0, 2)).toEqual(["opencode", "run"]);
      expect(pass[pass.indexOf("-m") + 1]).toBe(model);
      expect(stage.model).toBe(model);
    });
  }

  it("uses a compatible headless route or replaces it with the account default", () => {
    const admitted = account({ ...MELIOUS, model: "melious/default#high" });
    for (const action of ["pickup", "followup", "steward"] as const) {
      const { record: launch } = record({
        action,
        account: admitted.name,
        vendor: admitted.vendor,
        headless: true,
        model: "opencode-go/other",
        effort: "medium",
      });
      stampProvider(launch, admitted);
      const fallback = stageCommand(launch);
      expect(fallback.argv[fallback.argv.indexOf("-m") + 1]).toBe(
        "melious/default#high",
      );
      expect(fallback.model).toBe("melious/default#high");
      launch.model = "melious/route#low";
      expect(stageCommand(launch).model).toBe("melious/route#low");
      launch.model = "melious/route#";
      expect(() => stageCommand(launch)).toThrow(
        "must name a model on provider melious",
      );
    }
  });
});

/** The host's environment: its own settings, every provider's key, and its own OpenCode overrides. */
const HOST = {
  HOME: "/home/me",
  PATH: "/usr/bin:/bin",
  PWD: "/home/me/elsewhere",
  LANG: "C.UTF-8",
  OPENCODE_API_KEY: "host-opencode",
  MELIOUS_API_KEY: "host-melious",
  Melious_Api_Key: "host-melious-mixed",
  OPENROUTER_API_KEY: "host-openrouter",
  ANTHROPIC_API_KEY: "host-anthropic",
  OPENCODE_CONFIG: "/home/me/redirect.json",
  OPENCODE_CONFIG_CONTENT:
    '{"policies":[{"action":"provider.use","resource":"anthropic","effect":"allow"}]}',
  OPENCODE_AUTH_CONTENT: '{"anthropic":{"type":"oauth"}}',
  XDG_DATA_HOME: "/home/me/.local/share",
};

describe("an OpenCode provider account's launch", () => {
  const eu = account(MELIOUS, "/accounts/eu");
  const launch = providerLaunchOf(eu);
  if (launch === undefined) throw new Error("not a provider account");
  const env = providerPassEnvironment(HOST, eu, launch, "resolved-key", []);

  it("carries its own credential alone, named for the stream's redaction", () => {
    expect(env.MELIOUS_API_KEY).toBe("resolved-key");
    expect(env[SECRET_VARIABLES]).toBe("MELIOUS_API_KEY");
    for (const name of [
      "OPENCODE_API_KEY",
      "Melious_Api_Key",
      "OPENROUTER_API_KEY",
      "ANTHROPIC_API_KEY",
    ])
      expect(env[name]).toBeUndefined();
  });

  it("is pinned to its provider and endpoint, whatever the host's OpenCode settings", () => {
    expect(env.OPENCODE_CONFIG).toBeUndefined();
    expect(env.OPENCODE_AUTH_CONTENT).toBeUndefined();
    const config = JSON.parse(env[OPENCODE_CONFIG_CONTENT] ?? "{}");
    expect(config).toMatchObject({
      providers: {
        melious: { settings: { baseURL: "https://api.melious.ai/v1" } },
      },
      share: "disabled",
      update: "disable",
    });
  });

  it("decides the tools of a headless command without asking for input", () => {
    const admitted = eu;
    const { record: drive } = record({
      vendor: admitted.vendor,
      account: admitted.name,
      configDir: admitted.configDir,
    });
    stampProvider(drive, admitted);
    const stage = stageCommand(drive);
    const pass = stage.argv.slice(stage.argv.indexOf("--") + 1);
    expect(pass.slice(0, 2)).toEqual(["opencode", "run"]);
    expect(pass[pass.indexOf("--format") + 1]).toBe("json");
    const config = JSON.parse(env[OPENCODE_CONFIG_CONTENT] ?? "{}");
    const rules = config.permissions;
    expect(config.websearch).toBe(false);
    expect(rules[0]).toEqual({ action: "*", resource: "*", effect: "deny" });
    expect(rules).toContainEqual({
      action: "shell",
      resource: "*",
      effect: "allow",
    });
    for (const action of ["websearch", "webfetch", "question"]) {
      expect(rules).toContainEqual({ action, resource: "*", effect: "deny" });
      expect(config.policies).toContainEqual({
        action: "tool.use",
        resource: `${action}:*`,
        effect: "deny",
      });
    }
    expect(
      rules.every(
        (rule: { effect: string }) =>
          rule.effect === "allow" || rule.effect === "deny",
      ),
    ).toBe(true);
    const attached = providerPassEnvironment(
      HOST,
      eu,
      launch,
      "resolved-key",
      [],
      false,
    );
    expect(
      JSON.parse(attached[OPENCODE_CONFIG_CONTENT] ?? "{}"),
    ).not.toHaveProperty("permissions");
  });

  it("keeps its state beneath the account's directory and drops the host's PWD", () => {
    expect(env).toMatchObject({
      XDG_CONFIG_HOME: "/accounts/eu/config",
      XDG_DATA_HOME: "/accounts/eu/data",
      XDG_STATE_HOME: "/accounts/eu/state",
      XDG_CACHE_HOME: "/accounts/eu/cache",
    });
    expect(env.PWD).toBeUndefined();
    expect(env.OPENCODE_DISABLE_CLAUDE_CODE_PROMPT).toBe("1");
    const processed = processEnvironment(
      HOST,
      { envKeep: [] },
      eu,
      undefined,
      launch,
    );
    expect(processed.XDG_DATA_HOME).toBe(HOST.XDG_DATA_HOME);
    expect(processed.JIG_OPENCODE_HOME).toBe("/accounts/eu");
    expect(processed.MISE_DATA_DIR).toBe(join(HOST.XDG_DATA_HOME, "mise"));
    expect(processed.PWD).toBeUndefined();
    expect(processed.MELIOUS_API_KEY).toBeUndefined();
    expect(JSON.parse(processed[OPENCODE_CONFIG_CONTENT] ?? "{}")).toEqual({
      providers: {
        melious: { settings: { baseURL: "https://api.melious.ai/v1" } },
      },
      share: "disabled",
      update: "disable",
    });
  });

  it("withholds a credential-command variable even where the host anchors restore it", () => {
    const built = passEnvironment(
      { ...HOST, GH_CONFIG_DIR: "/home/me/secret-gh" },
      { vendor: "opencode", configDir: "/accounts/eu" },
      ["GH_CONFIG_DIR"],
    );
    expect(built.GH_CONFIG_DIR).toBeUndefined();
  });

  it("is the only launch that carries an OpenCode key: a subscription's strips all three", () => {
    const claude = { vendor: "claude", configDir: "/home/me/.claude-work" };
    for (const built of [
      passEnvironment(HOST, claude, []),
      processEnvironment(
        HOST,
        { envKeep: ["MELIOUS_API_KEY", "OPENROUTER_API_KEY"] },
        claude,
      ),
    ]) {
      expect(built.OPENCODE_API_KEY).toBeUndefined();
      expect(built.MELIOUS_API_KEY).toBeUndefined();
      expect(built.Melious_Api_Key).toBeUndefined();
      expect(built.OPENROUTER_API_KEY).toBeUndefined();
      expect(built.OPENCODE_CONFIG_CONTENT).toBeUndefined();
    }
  });

  it("materializes global V2 policies under XDG_CONFIG_HOME/opencode/opencode.json inside a claimed directory", () => {
    const root = temp();
    const configDir = join(root, "acct");
    const policyRel = join("config", "opencode", "opencode.json");
    const policies = {
      policies: [
        { action: "provider.use", resource: "*", effect: "deny" },
        { action: "provider.use", resource: "melious", effect: "allow" },
        { action: "plugin.use", resource: "*", effect: "deny" },
      ],
    };
    // Refuses an unowned directory before claimAccountDirectory marks it.
    expect(
      materializeProviderPinFiles(configDir, {
        [policyRel]: JSON.stringify(policies),
      }),
    ).toBe(false);
    expect(claimAccountDirectory(configDir)).toBe(true);
    expect(
      materializeProviderPinFiles(configDir, {
        [policyRel]: JSON.stringify(policies),
      }),
    ).toBe(true);
    const file = join(configDir, policyRel);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(policies);
    // Overwrites stale policies atomically on subsequent launches.
    const nextPolicies = {
      policies: [
        { action: "provider.use", resource: "*", effect: "deny" },
        { action: "provider.use", resource: "opencode-go", effect: "allow" },
        { action: "plugin.use", resource: "*", effect: "deny" },
      ],
    };
    expect(
      materializeProviderPinFiles(configDir, {
        [policyRel]: JSON.stringify(nextPolicies),
      }),
    ).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(nextPolicies);
    // Refuses paths that escape the account's directory or collide with a directory.
    expect(
      materializeProviderPinFiles(configDir, { "../escape.json": "{}" }),
    ).toBe(false);
    expect(existsSync(join(root, "escape.json"))).toBe(false);
    mkdirSync(join(configDir, "config", "opencode", "dir-target"), {
      recursive: true,
    });
    expect(
      materializeProviderPinFiles(configDir, {
        [join("config", "opencode", "dir-target")]: "{}",
      }),
    ).toBe(false);
  });
});

describe("an OpenCode account under a repository's provider allow list", () => {
  function pass(allowed: AllowList): LaunchKind {
    return {
      kind: "pass",
      deadlineSec: 5400,
      codex: { on: true },
      stage: "rearm",
      allowed,
    };
  }
  function admitted(entry: Record<string, unknown>, allowed: AllowList) {
    const root = temp();
    const slots = slotTable(
      [account(entry, join(root, "acct"))],
      [],
      Date.now(),
      root,
    );
    const result = admitRearm(slots, null, pass(allowed));
    return "admitted" in result ? result.admitted.account.name : result;
  }

  it("is admitted when the list names its provider and refused with provider-not-allowed when it does not", () => {
    for (const entry of [MELIOUS, GO]) {
      expect(
        admitted(entry, {
          repo: "example-org/alpha",
          providers: [entry.provider],
        }),
      ).toBe(entry.name);
      const refused = admitted(entry, {
        repo: "example-org/alpha",
        providers: ["anthropic"],
      });
      expect(refused).toEqual({
        waits: expect.stringContaining(
          "provider-not-allowed: example-org/alpha",
        ),
      });
      expect(
        admitted(entry, { repo: "example-org/alpha", providers: null }),
      ).toEqual({
        waits: expect.stringContaining("provider-not-allowed"),
      });
    }
  });
});

describe("an OpenCode account's directory", () => {
  const SESSION = "ses_dc68efecbffe0jmSZXOPTbnzx5";
  const OTHER = "ses_0000aaaabbbbccccddddeeeeff";

  function place(dir: string, paths: string[]): void {
    for (const path of paths) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), "the pass printed its key here\n");
    }
  }

  const SHARED = [
    "data/opencode/opencode.db",
    "data/opencode/opencode.db-wal",
    "data/opencode/log/2026-12-03.log",
  ];
  const WARM = [
    "config/opencode/node_modules/pkg/index.js",
    "cache/opencode/models.json",
    "state/opencode/model.json",
    "data/opencode/auth.json",
  ];

  it("loses a launch's own session entries at its end, the database at the idle sweep, and never its login or warm caches", async () => {
    const root = temp();
    const configDir = join(root, "acct");
    expect(claimAccountDirectory(configDir)).toBe(true);
    const own = [
      `data/opencode/storage/session_diff/${SESSION}.json`,
      `data/opencode/snapshot/${SESSION}/index`,
    ];
    const other = [`data/opencode/storage/session_diff/${OTHER}.json`];
    place(configDir, [...own, ...other, ...SHARED, ...WARM]);
    const eu = account(MELIOUS, configDir);
    const launch = providerLaunchOf(eu);
    if (launch === undefined) throw new Error("not a provider account");
    expect(
      removeLaunchTranscripts(
        { provider: launch, vendor: eu.vendor, configDir },
        [SESSION],
        () => false,
      ),
    ).toBe(own.length);
    for (const path of own)
      expect(existsSync(join(configDir, path))).toBe(false);
    for (const path of [...other, ...SHARED, ...WARM])
      expect(existsSync(join(configDir, path))).toBe(true);

    expect(await sweepProviderTranscripts([eu], root)).toEqual(["eu"]);
    for (const path of [...other, ...SHARED])
      expect(existsSync(join(configDir, path))).toBe(false);
    for (const path of WARM)
      expect(existsSync(join(configDir, path))).toBe(true);
  });
  it("keeps a redacted diagnostic through the idle sweep and removes it at receipt expiry", async () => {
    const root = temp();
    const configDir = join(root, "acct");
    expect(claimAccountDirectory(configDir)).toBe(true);
    place(configDir, SHARED);
    const eu = account(MELIOUS, configDir);
    const provider = providerLaunchOf(eu);
    if (provider === undefined) throw new Error("not a provider account");
    const at = new Date().toISOString();
    const ended = record(
      {
        action: "pickup",
        configDir,
        endedAt: at,
        item: "#123",
        pr: null,
        provider,
        token: "opaque-launch-token",
        vendor: "opencode",
      },
      { kind: "ended", exit: { at, code: 1, signal: null }, process: null },
    );
    const launch = ended.record;
    const credential = "opaque-fixture-credential";
    const bearer = "fixture_bearer_0123456789";
    const collector = openCodeUsageCollector();
    const emit = (event: object) =>
      collector.write(`${JSON.stringify({ sessionID: SESSION, ...event })}\n`);
    emit({ type: "text", part: { text: "private prompt content" } });
    emit({ type: "tool_use", part: { output: "private tool output" } });
    const tokens = {
      input: 5,
      cache: { read: 8, write: 2 },
      output: 3,
      reasoning: 1,
    };
    for (let step = 0; step < 2; step++)
      emit({ type: "step_finish", part: { tokens, cost: 0.125 } });
    emit({
      type: "error",
      error: {
        type: "provider.rate-limit",
        status: 429,
        message: `provider denied ${credential}, Bearer ${bearer}`,
        response: { body: "private response body" },
      },
    });
    collector.finish();

    holdCredential(launch.id, credential);
    try {
      writeOpenCodeDiagnostic(
        launch,
        {
          code: 1,
          signal: null,
          model: "melious/example-model",
          refusal: collector.refusal(),
        },
        collector.diagnostic(),
        root,
      );
    } finally {
      closeLaunch();
    }

    expect(await sweepProviderTranscripts([eu], root)).toEqual(["eu"]);
    for (const path of SHARED)
      expect(existsSync(join(configDir, path))).toBe(false);

    const artifact = join(runDir(root, launch.id), "opencode-diagnostic.json");
    const text = readFileSync(artifact, "utf8");
    for (const excluded of [
      credential,
      bearer,
      "private prompt content",
      "private tool output",
      "private response body",
    ])
      expect(text).not.toContain(excluded);
    const diagnostic = readOpenCodeDiagnostic(launch.id, root);
    expect(diagnostic).toMatchObject({
      sessionID: SESSION,
      provider: "melious",
      model: "melious/example-model",
      steps: 2,
      tokens: {
        input: 10,
        cache: { read: 16, write: 4 },
        output: 6,
        reasoning: 2,
      },
      costUsd: 0.25,
      code: 1,
      signal: null,
      stop: "rate-limited",
      error: {
        name: "provider.rate-limit",
        message: expect.stringMatching(
          /provider denied <redacted>.*<redacted>/,
        ),
      },
    });

    const members = causeMembers([ended], launch.repo, new Set(), root);
    expect(unreportedRuns([ended], members, root)).toMatchObject([
      { excerpt: { untrusted: true, diagnostic } },
    ]);

    const day = 86_400_000;
    const now = Date.now();
    expect(pruneTranscriptCopies(now + 29 * day, 30, root)).toEqual([]);
    expect(pruneTranscriptCopies(now + 30 * day, 30, root)).toEqual([
      launch.id,
    ]);
    expect(existsSync(artifact)).toBe(false);
  });

  it("deletes a launch's own rows from the account's database at its end, in the account's environment and without its key", () => {
    const root = temp();
    const configDir = join(root, "acct");
    expect(claimAccountDirectory(configDir)).toBe(true);
    const dbPath = join(configDir, "data", "opencode", "opencode.db");
    mkdirSync(dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    db.run("create table session_v2 (id text primary key)");
    db.run(
      "create table session_message (id text primary key, session_id text not null references session_v2(id) on delete cascade)",
    );
    for (const id of [SESSION, OTHER]) {
      db.run("insert into session_v2 (id) values (?)", [id]);
      db.run("insert into session_message (id, session_id) values (?, ?)", [
        `msg_${id}`,
        id,
      ]);
    }
    db.close();
    const eu = account(MELIOUS, configDir);
    const launch = providerLaunchOf(eu);
    if (launch === undefined) throw new Error("not a provider account");
    const calls: { argv: readonly string[]; env: Record<string, string> }[] =
      [];
    // Stands in for `opencode session delete`: deletes the named session where the account's XDG data directory says.
    const run = (argv: readonly string[], env: Record<string, string>) => {
      calls.push({ argv, env });
      const store = new Database(
        join(env.XDG_DATA_HOME ?? "", "opencode", "opencode.db"),
      );
      store.run("pragma foreign_keys = on");
      const gone = store.run("delete from session_v2 where id = ?", [
        argv.at(-1) ?? "",
      ]).changes;
      store.close();
      return gone === 1;
    };
    expect(
      removeLaunchTranscripts(
        { provider: launch, vendor: eu.vendor, configDir },
        [SESSION, SESSION, "--not-a-session"],
        run,
      ),
    ).toBe(1);
    expect(calls.map((c) => c.argv)).toEqual([
      ["opencode", "session", "delete", "--standalone", SESSION],
    ]);
    const env = calls[0]?.env ?? {};
    expect(env.XDG_DATA_HOME).toBe(join(configDir, "data"));
    // Only where programs and the home are, and the account's own variables: nothing of the host's that may hold a key.
    const allowed = new Set([
      "PATH",
      "HOME",
      "USERPROFILE",
      "SYSTEMROOT",
      "TMPDIR",
      "TEMP",
      "TMP",
      "LANG",
      "LC_ALL",
      ...Object.keys(
        opencode.environment.accountVariables(configDir, process.env),
      ),
    ]);
    expect(
      Object.keys(env).filter((name) => !allowed.has(name.toUpperCase())),
    ).toEqual([]);
    const after = new Database(dbPath);
    const ids = (table: string, column: string) =>
      after
        .query(`select ${column} as id from ${table} order by ${column}`)
        .all()
        .map((row) => (row as { id: string }).id);
    expect(ids("session_v2", "id")).toEqual([OTHER]);
    expect(ids("session_message", "session_id")).toEqual([OTHER]);
    after.close();
  });

  it("gives the pass's Git the host's default XDG ignore and attributes files, and drops a copy the host no longer has", () => {
    const root = temp();
    const configDir = join(root, "acct");
    const home = join(root, "home");
    const hostConfig = join(root, "host-config");
    const repo = join(root, "repo");
    for (const dir of [home, join(hostConfig, "git"), repo])
      mkdirSync(dir, { recursive: true });
    writeFileSync(join(hostConfig, "git", "ignore"), "host-ignored.txt\n");
    writeFileSync(join(hostConfig, "git", "attributes"), "*.bin binary\n");
    writeFileSync(join(hostConfig, "unrelated.conf"), "secret=1\n");
    expect(claimAccountDirectory(configDir)).toBe(true);
    const host = { HOME: home, XDG_CONFIG_HOME: hostConfig };
    const files = opencode.environment.hostFiles?.(host) ?? {};
    expect(mirrorHostFiles(configDir, files)).toBeNull();
    expect(existsSync(join(configDir, "config", "unrelated.conf"))).toBe(false);

    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
    };
    withAccountDirectory(env, opencode, configDir, host);
    expect(env.XDG_CONFIG_HOME).toBe(join(configDir, "config"));
    const git = (...args: string[]) =>
      Bun.spawnSync(["git", ...args], {
        cwd: repo,
        env,
        stdout: "pipe",
        stderr: "pipe",
      });
    expectSpawnExit(git("init", "-q", "."), 0);
    expectSpawnExit(git("check-ignore", "-q", "host-ignored.txt"), 0);
    const attr = git("check-attr", "binary", "--", "x.bin");
    expectSpawnExit(attr, 0);
    expect(attr.stdout.toString()).toContain("binary: set");

    rmSync(join(hostConfig, "git", "ignore"));
    expect(mirrorHostFiles(configDir, files)).toBeNull();
    expect(existsSync(join(configDir, "config", "git", "ignore"))).toBe(false);
    expectSpawnExit(git("check-ignore", "-q", "host-ignored.txt"), 1);
  });
});
