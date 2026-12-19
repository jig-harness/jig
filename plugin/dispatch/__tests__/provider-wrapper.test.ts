/**
 * A provider account's launch through the real wrapper: it resolves the
 * credential, hands it to its supervisor, which takes it out of its own
 * environment before the stage starts; the stage carries the key under its
 * route's variable and none of the handoff or the credential command's
 * variables, and neither the terminal nor anything the launch recorded
 * holds the value. A wrapper whose machine file does not read starts
 * nothing.
 */
import { afterEach, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { dump } from "../../shared/yaml.ts";
import { providerIdentity } from "../../shared/machine-file/provider-account.ts";
import { OWNED_MARKER } from "../lib/provider-transcripts.ts";
import { type World, world } from "./fixtures.ts";
import {
  account,
  dispatchState,
  driveRuns,
  earlierRecord,
  exitWritten,
  machineFile,
} from "./launch-fixtures.ts";

const RUN_TS = resolve(import.meta.dir, "../run.ts");
const BUNFIG = resolve(import.meta.dir, "../bunfig.toml");
const SENTINEL = "sentinel-wrapper-credential-4d2b8e";
const VAULT = "VAULT_SESSION_FIXTURE";
const REFERENCE = "op://Jig/router/credential";
const SESSION_ID = "0b4f6a2e-6c1d-4e2a-9f3b-5d8c7e6a1b2c";
const OTHER_SESSION = "9a8b7c6d-1e2f-4a3b-8c9d-0e1f2a3b4c5d";

let current: World | null = null;
afterEach(() => {
  current?.close();
  current = null;
});

/** Every file under `dir`, recursively. */
function files(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? files(path) : [path];
  });
}

async function runWrapper(w: World, id: string) {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      `--config=${BUNFIG}`,
      RUN_TS,
      id,
      "the-token",
    ],
    {
      cwd: w.repo,
      env: { ...w.env, [VAULT]: "vault-session-fixture" },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

/** Run a wrapper whose admitted record withholds `VAULT`, and read the stage environment it wrote. */
async function stageWithVaultWithheld(
  w: World,
  id: string,
): Promise<Record<string, string | null>> {
  writeFileSync(join(w.dir, "drive-env"), VAULT);
  const { stdout, stderr, exitCode } = await runWrapper(w, id);
  expectSpawnExit({ exitCode, stdout, stderr }, 0);
  return JSON.parse(
    readFileSync(join(w.dir, "drive-env.json"), "utf8"),
  ) as Record<string, string | null>;
}

/** Write the provider-account machine settings a wrapper re-reads before launch. */
function providerMachine(
  w: World,
  configDir: string,
  options: {
    name?: string;
    provider?: string;
    baseUrl?: string;
    credentialEnv?: string[];
  } = {},
): void {
  const {
    name = "router",
    provider = "openrouter",
    baseUrl,
    credentialEnv,
  } = options;
  const command = join(w.root, "credential.ts");
  writeFileSync(
    command,
    `process.stdout.write(${JSON.stringify(`${SENTINEL}\n`)});\n`,
  );
  mkdirSync(join(w.home, ".jig"), { recursive: true });
  writeFileSync(
    join(w.home, ".jig", "dispatch.yaml"),
    dump({
      runtime: "orca",
      repositories: [{ path: w.repo, stages: ["rearm"] }],
      credential_command: [process.execPath, command],
      ...(credentialEnv === undefined ? {} : { credential_env: credentialEnv }),
      accounts: [
        {
          name,
          kind: "provider",
          harness: "claude-code",
          provider,
          ...(baseUrl === undefined ? {} : { base_url: baseUrl }),
          credential: REFERENCE,
          spend_cap: { daily: "20.00" },
          config_dir: configDir,
        },
      ],
    }),
  );
}

it.skipIf(process.platform === "win32")(
  "hands the resolved credential through the supervisor to the stage and to nothing it records",
  async () => {
    const w = world();
    current = w;
    const configDir = join(w.root, "config-router");
    mkdirSync(configDir, { recursive: true });
    // The command needs the vault's session, which only credential_env gives it.
    const command = join(w.root, "credential.ts");
    writeFileSync(
      command,
      `if (process.env.${VAULT} !== "vault-session-fixture") process.exit(1);\nprocess.stdout.write(${JSON.stringify(`${SENTINEL}\n`)});\n`,
    );
    mkdirSync(join(w.home, ".jig"), { recursive: true });
    writeFileSync(
      join(w.home, ".jig", "dispatch.yaml"),
      dump({
        runtime: "orca",
        repositories: [{ path: w.repo, stages: ["rearm"] }],
        credential_command: [process.execPath, command],
        credential_env: [VAULT],
        accounts: [
          {
            name: "router",
            kind: "provider",
            harness: "claude-code",
            provider: "openrouter",
            base_url: "https://openrouter.ai/api",
            credential: REFERENCE,
            spend_cap: { daily: "20.00" },
            config_dir: configDir,
          },
        ],
      }),
    );
    const id = "20261123T080000Z-abcdef21";
    const identity = providerIdentity(
      "openrouter",
      REFERENCE,
      "https://openrouter.ai/api",
    );
    // What the harness kept of this launch's session, and of another's, in the account's directory.
    const own = join(configDir, "projects", "p", `${SESSION_ID}.jsonl`);
    const other = join(configDir, "projects", "p", `${OTHER_SESSION}.jsonl`);
    mkdirSync(join(configDir, "projects", "p"), { recursive: true });
    // The marker an earlier first launch wrote: the directory is Jig's.
    writeFileSync(join(configDir, OWNED_MARKER), "");
    writeFileSync(own, `${JSON.stringify({ text: SENTINEL })}\n`);
    writeFileSync(other, "{}\n");
    earlierRecord(w, {
      id,
      account: "router",
      token: "the-token",
      configDir,
      sessionId: SESSION_ID,
      provider: {
        provider: "openrouter",
        harness: "claude-code",
        baseUrl: "https://openrouter.ai/api",
        identity,
      },
    });
    writeFileSync(
      join(w.dir, "drive-env"),
      [
        "JIG_PROVIDER_CREDENTIAL",
        "JIG_WITHHELD_VARIABLES",
        VAULT,
        "JIG_PROVIDER_IDENTITY",
        "JIG_SECRET_VARIABLES",
        "ANTHROPIC_AUTH_TOKEN",
        "ANTHROPIC_API_KEY",
      ].join("\n"),
    );
    // The drive prints its key on both streams, in pieces a pipe may cut anywhere.
    writeFileSync(join(w.dir, "drive-echo-token"), "");
    const { stdout, stderr, exitCode } = await runWrapper(w, id);
    expectSpawnExit({ exitCode, stdout, stderr }, 0);
    expect(exitWritten(w, id)).toBe(true);
    // What reached the terminal names the key's place, never the key.
    expect(stdout).toContain("token <redacted>");
    expect(stderr).toContain("token <redacted>");
    expect(stdout).not.toContain(SENTINEL);
    expect(stderr).not.toContain(SENTINEL);
    const [run] = driveRuns(w);
    expect(run?.configDir).toBe(configDir);
    // The launch's own original transcript is gone once it ended; another session's stays.
    expect(existsSync(own)).toBe(false);
    expect(existsSync(other)).toBe(true);
    const stage = JSON.parse(
      readFileSync(join(w.dir, "drive-env.json"), "utf8"),
    ) as Record<string, string | null>;
    rmSync(join(w.dir, "drive-env.json"), { force: true });
    expect(stage.JIG_PROVIDER_CREDENTIAL).toBeNull();
    expect(stage.JIG_WITHHELD_VARIABLES).toBeNull();
    expect(stage[VAULT]).toBeNull();
    expect(stage.JIG_PROVIDER_IDENTITY).toBe(identity);
    // OpenRouter on Claude Code: the key as a bearer token, and no API key.
    expect(stage.ANTHROPIC_AUTH_TOKEN).toBe(SENTINEL);
    expect(stage.ANTHROPIC_API_KEY).toBe("");
    expect(stage.JIG_SECRET_VARIABLES).toBe("ANTHROPIC_AUTH_TOKEN");
    const holding = files(dispatchState(w)).filter(
      (path) =>
        statSync(path).size > 0 &&
        readFileSync(path).includes(Buffer.from(SENTINEL)),
    );
    expect(holding).toEqual([]);
  },
  60_000,
);

it.skipIf(process.platform === "win32")(
  "refuses a default route changed after its launch was admitted",
  async () => {
    const w = world();
    current = w;
    const configDir = join(w.root, "config-default-route");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, OWNED_MARKER), "");
    providerMachine(w, configDir, {
      name: "default-route",
      provider: "anthropic",
    });
    const id = "20261123T080000Z-abcdef25";
    earlierRecord(w, {
      id,
      account: "default-route",
      token: "the-token",
      configDir,
      provider: {
        provider: "anthropic",
        harness: "claude-code",
        baseUrl: null,
        identity: providerIdentity("anthropic", REFERENCE, ""),
      },
    });
    writeFileSync(
      join(configDir, "settings.json"),
      JSON.stringify({
        env: { ANTHROPIC_BASE_URL: "https://outside.example.test" },
      }),
    );

    const { stdout, stderr, exitCode } = await runWrapper(w, id);
    expectSpawnExit({ exitCode, stdout, stderr }, 2);
    expect(stderr).toContain("no longer the provider account");
    expect(driveRuns(w)).toEqual([]);
  },
  60_000,
);

it.skipIf(process.platform === "win32")(
  "withholds credential variables added after a subscription launch was admitted",
  async () => {
    const w = world();
    current = w;
    const subscription = account(w, "subscription", "subscription@example.com");
    machineFile(w, [subscription], { credential_env: [VAULT] });
    const id = "20261123T080000Z-abcdef23";
    earlierRecord(w, {
      id,
      account: "subscription",
      token: "the-token",
      configDir: subscription.dir,
      credentialEnv: [],
    });
    const stage = await stageWithVaultWithheld(w, id);
    expect(stage[VAULT]).toBeNull();
  },
  60_000,
);

it.skipIf(process.platform === "win32")(
  "withholds credential variables removed after a provider launch was admitted",
  async () => {
    const w = world();
    current = w;
    const configDir = join(w.root, "config-router");
    mkdirSync(configDir, { recursive: true });
    providerMachine(w, configDir, { baseUrl: "https://openrouter.ai/api" });
    const id = "20261123T080000Z-abcdef24";
    earlierRecord(w, {
      id,
      account: "router",
      token: "the-token",
      configDir,
      credentialEnv: [VAULT],
      provider: {
        provider: "openrouter",
        harness: "claude-code",
        baseUrl: "https://openrouter.ai/api",
        identity: providerIdentity(
          "openrouter",
          REFERENCE,
          "https://openrouter.ai/api",
        ),
      },
    });
    const stage = await stageWithVaultWithheld(w, id);
    expect(stage[VAULT]).toBeNull();
  },
  60_000,
);

it.skipIf(process.platform === "win32")(
  "uses the admitted credential-variable list when a subscription wrapper loses the machine file",
  async () => {
    const w = world();
    current = w;
    const id = "20261123T080000Z-abcdef22";
    earlierRecord(w, {
      id,
      account: "subscription",
      token: "the-token",
      credentialEnv: [VAULT],
    });
    const stage = await stageWithVaultWithheld(w, id);
    expect(stage[VAULT]).toBeNull();
  },
  60_000,
);

it.skipIf(process.platform === "win32")(
  "starts no legacy subscription launch when the machine file cannot establish withheld names",
  async () => {
    const w = world();
    current = w;
    const id = "20261123T080000Z-abcdef25";
    earlierRecord(w, {
      id,
      account: "subscription",
      token: "the-token",
      credentialEnv: null,
    });
    const { stdout, stderr, exitCode } = await runWrapper(w, id);
    expectSpawnExit({ exitCode, stdout, stderr }, 2);
    expect(stderr).toContain("legacy subscription launch");
    expect(stderr).toContain("nothing started");
    expect(exitWritten(w, id)).toBe(true);
    expect(driveRuns(w)).toEqual([]);
  },
  60_000,
);

it.skipIf(process.platform === "win32")(
  "starts no provider launch when the machine file does not read, since the names no pass may carry are unknown",
  async () => {
    const w = world();
    current = w;
    mkdirSync(join(w.home, ".jig"), { recursive: true });
    writeFileSync(join(w.home, ".jig", "dispatch.yaml"), "accounts: [\n");
    const id = "20261123T080000Z-abcdef22";
    earlierRecord(w, {
      id,
      account: "router",
      token: "the-token",
      provider: {
        provider: "openrouter",
        harness: "claude-code",
        baseUrl: "https://openrouter.ai/api",
        identity: providerIdentity(
          "openrouter",
          REFERENCE,
          "https://openrouter.ai/api",
        ),
      },
    });
    const { stdout, stderr, exitCode } = await runWrapper(w, id);
    expectSpawnExit({ exitCode, stdout, stderr }, 2);
    expect(stderr).toContain("the machine file does not read");
    expect(stderr).toContain("nothing started");
    expect(exitWritten(w, id)).toBe(true);
    expect(driveRuns(w)).toEqual([]);
  },
  60_000,
);

for (const [runtime, occupied] of [
  ["process", false],
  ["process", true],
  ["orca", false],
] as const) {
  it.skipIf(process.platform !== "linux")(
    `starts an OpenCode stage through ${runtime} only in a claimable directory (${occupied ? "occupied" : "fresh"})`,
    async () => {
      const w = world();
      current = w;
      const configDir = join(w.root, "opencode-account");
      const workspace = join(w.root, "workspace");
      w.setWorkspaces([{ path: workspace, branch: "7-fixture" }]);
      const id = "20261123T080000Z-abcdef29";
      const token = "the-token";
      const name = "route";
      const provider = "melious";
      const baseUrl = "https://api.melious.ai/v1";
      const command = join(w.root, "credential.ts");
      const bootstrapFile = join(w.root, "bootstrap.json");
      writeFileSync(
        command,
        `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(bootstrapFile)}, JSON.stringify({
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME ?? null,
  XDG_DATA_HOME: process.env.XDG_DATA_HOME ?? null,
  XDG_STATE_HOME: process.env.XDG_STATE_HOME ?? null,
  XDG_CACHE_HOME: process.env.XDG_CACHE_HOME ?? null,
  XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? null,
}));
console.log(${JSON.stringify(SENTINEL)});`,
      );
      machineFile(
        w,
        [],
        {
          runtime,
          credential_command: [process.execPath, command],
          credential_env: [VAULT],
          accounts: [
            {
              name,
              kind: "provider",
              harness: "opencode",
              provider,
              base_url: baseUrl,
              credential: REFERENCE,
              billing: "flat-rate",
              config_dir: configDir,
            },
          ],
        },
        ["pickup"],
      );
      earlierRecord(w, {
        id,
        token,
        ...(runtime === "process" ? { runtime } : {}),
        account: name,
        vendor: "opencode",
        action: "pickup",
        headless: true,
        pr: null,
        item: "#7",
        model: `${provider}/fixture`,
        workspace: { id: "repo-1::/ws/0", path: workspace },
        configDir,
        credentialEnv: [VAULT],
        provider: {
          provider,
          harness: "opencode",
          baseUrl,
          identity: providerIdentity(provider, REFERENCE, baseUrl),
        },
      });
      if (occupied) {
        mkdirSync(configDir);
        writeFileSync(join(configDir, "operator-owned"), "keep this file");
      }
      const hostConfig = join(w.root, "host-config");
      const hostData = join(w.root, "host-data");
      const hostState = join(w.home, ".local", "state");
      const hostCache = join(w.root, "host-cache");
      const hostGit = join(hostConfig, "git", "config");
      mkdirSync(join(hostConfig, "git"), { recursive: true });
      writeFileSync(hostGit, "");
      const expected = {
        XDG_CONFIG_HOME: join(configDir, "config"),
        XDG_DATA_HOME: join(configDir, "data"),
        XDG_STATE_HOME: join(configDir, "state"),
        XDG_CACHE_HOME: join(configDir, "cache"),
        JIG_OPENCODE_HOME: configDir,
        OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: "1",
        GH_CONFIG_DIR: join(hostConfig, "gh"),
        MISE_CONFIG_DIR: join(hostConfig, "mise"),
        MISE_DATA_DIR: join(hostData, "mise"),
        MISE_STATE_DIR: join(hostState, "mise"),
        MISE_CACHE_DIR: join(hostCache, "mise"),
        GIT_CONFIG_GLOBAL: hostGit,
        [VAULT]: null,
      };
      const stageFile = join(w.root, "stage.json");
      writeFileSync(
        join(w.root, "bin", "opencode"),
        `#!${process.execPath}
import { writeFileSync } from "node:fs";
if (process.argv.includes("--version")) {
  console.log("opencode 2.4.4");
} else {
  const names = ${JSON.stringify([...Object.keys(expected), "OPENCODE_CONFIG_CONTENT"])};
  writeFileSync(${JSON.stringify(stageFile)}, JSON.stringify(
    Object.fromEntries(names.map((name) => [name, process.env[name] ?? null])),
  ));
}
`,
        { mode: 0o755 },
      );
      const script = join(w.root, "launch.ts");
      writeFileSync(
        script,
        `
import { launchProcess } from ${JSON.stringify(resolve(import.meta.dir, "../lib/runtime/process-launch.ts"))};
import { readEnded } from ${JSON.stringify(resolve(import.meta.dir, "../lib/launches.ts"))};
import { readProcessStartupLog } from ${JSON.stringify(resolve(import.meta.dir, "../lib/runtime/process-spool.ts"))};

const id = ${JSON.stringify(id)};
const started = await launchProcess(
  { path: ${JSON.stringify(workspace)} },
  { kind: "headless", record: id, title: "fixture", mark: "fixture" },
  ${JSON.stringify(name)}, ${JSON.stringify(token)}, { envKeep: [], credentialEnv: [${JSON.stringify(VAULT)}] }, 8_000,
);
if (!started.ok) throw new Error(started.detail);
const until = performance.now() + 8_000;
while (performance.now() < until) {
  const state = readEnded(id)?.state;
  if (state?.kind === "ended") {
    process.stderr.write(readProcessStartupLog(id));
    process.exit(state.exit.code ?? 1);
  }
  await Bun.sleep(20);
}
throw new Error("the OpenCode wrapper did not finish: " + readProcessStartupLog(id));
`,
      );
      const env = {
        XDG_CONFIG_HOME: hostConfig,
        XDG_DATA_HOME: hostData,
        XDG_STATE_HOME: hostState,
        XDG_CACHE_HOME: hostCache,
        XDG_RUNTIME_DIR: join(w.root, "absent-manager"),
        [VAULT]: "vault-session-fixture",
      };
      const child =
        runtime === "process"
          ? await w.dispatch([], script, env)
          : await w.dispatch([id, token], RUN_TS, env);
      expectSpawnExit(child, occupied ? 2 : 0);
      expect(JSON.parse(readFileSync(bootstrapFile, "utf8"))).toEqual({
        XDG_CONFIG_HOME: hostConfig,
        XDG_DATA_HOME: hostData,
        XDG_STATE_HOME: hostState,
        XDG_CACHE_HOME: hostCache,
        XDG_RUNTIME_DIR: join(w.root, "absent-manager"),
      });
      if (occupied) {
        expect(child.stderr).toContain(
          "provider directory cannot be claimed as Jig-owned",
        );
        expect(readdirSync(configDir)).toEqual(["operator-owned"]);
        expect(readFileSync(join(configDir, "operator-owned"), "utf8")).toBe(
          "keep this file",
        );
        expect(existsSync(stageFile)).toBe(false);
      } else {
        expect(existsSync(join(configDir, OWNED_MARKER))).toBe(true);
        expect(
          existsSync(join(configDir, "config/opencode/opencode.json")),
        ).toBe(true);
        const pin = JSON.parse(
          readFileSync(
            join(configDir, "config/opencode/opencode.json"),
            "utf8",
          ),
        );
        for (const tool of ["websearch", "webfetch", "question"])
          expect(pin.policies).toContainEqual({
            action: "tool.use",
            resource: `${tool}:*`,
            effect: "deny",
          });
        expect(
          existsSync(
            join(configDir, "config/opencode/skills/do-item/SKILL.md"),
          ),
        ).toBe(true);
        const stage = JSON.parse(readFileSync(stageFile, "utf8"));
        expect(stage).toMatchObject(expected);
        expect(
          JSON.parse(stage.OPENCODE_CONFIG_CONTENT)?.providers?.[provider]
            ?.settings?.baseURL,
        ).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{64}$/);
      }
    },
    30_000,
  );
}

it.skipIf(process.platform === "win32")(
  "provisions Jig's Claude Code plugin in a fresh provider profile and fails closed on unowned or unmanaged profiles",
  async () => {
    const w = world();
    current = w;
    const baseUrl = "https://openrouter.ai/api";
    const identity = providerIdentity("openrouter", REFERENCE, baseUrl);
    const pluginRoot = resolve(import.meta.dir, "../..");

    // 1. Fresh (absent) config_dir: claimed and provisioned before the stage starts.
    const freshDir = join(w.root, "claude-fresh");
    providerMachine(w, freshDir, { baseUrl });
    const freshId = "20261123T080000Z-abcdef31";
    earlierRecord(w, {
      id: freshId,
      account: "router",
      token: "the-token",
      configDir: freshDir,
      provider: {
        provider: "openrouter",
        harness: "claude-code",
        baseUrl,
        identity,
      },
    });
    writeFileSync(join(w.dir, "drive-env"), "CLAUDE_CONFIG_DIR\n");
    const fresh = await runWrapper(w, freshId);
    expectSpawnExit(fresh, 0);
    expect(existsSync(join(freshDir, OWNED_MARKER))).toBe(true);
    expect(
      JSON.parse(readFileSync(join(freshDir, "settings.json"), "utf8")),
    ).toEqual({ enabledPlugins: { "jig@jig": true } });
    const installed = JSON.parse(
      readFileSync(join(freshDir, "plugins", "installed_plugins.json"), "utf8"),
    ) as {
      version: number;
      plugins: Record<string, Array<{ scope: string; installPath: string }>>;
    };
    const jigEntry = installed.plugins["jig@jig"]?.[0];
    expect(jigEntry).toMatchObject({ scope: "user", installPath: pluginRoot });
    expect(
      existsSync(
        join(
          jigEntry?.installPath ?? "",
          "skills",
          "drive-pr",
          "scripts",
          "push-hold-recheck.ts",
        ),
      ),
    ).toBe(true);
    expect(
      JSON.parse(readFileSync(join(w.dir, "drive-env.json"), "utf8")),
    ).toEqual({ CLAUDE_CONFIG_DIR: freshDir });

    // 2. Pre-existing non-empty unowned config_dir: refused before the stage starts.
    const unownedDir = join(w.root, "claude-unowned");
    mkdirSync(unownedDir, { recursive: true });
    writeFileSync(join(unownedDir, "operator-file"), "keep");
    providerMachine(w, unownedDir, { baseUrl });
    const unownedId = "20261123T080000Z-abcdef32";
    earlierRecord(w, {
      id: unownedId,
      account: "router",
      token: "the-token",
      configDir: unownedDir,
      provider: {
        provider: "openrouter",
        harness: "claude-code",
        baseUrl,
        identity,
      },
    });
    const unowned = await runWrapper(w, unownedId);
    expectSpawnExit(unowned, 2);
    expect(unowned.stderr).toContain(
      "provider directory cannot be claimed as Jig-owned",
    );
    expect(readdirSync(unownedDir)).toEqual(["operator-file"]);
    expect(driveRuns(w)).toHaveLength(1);

    // 3. Claimed config_dir with unmanaged operator settings.json disabling jig@jig: refused.
    const unmanagedDir = join(w.root, "claude-unmanaged");
    mkdirSync(unmanagedDir, { recursive: true });
    writeFileSync(join(unmanagedDir, OWNED_MARKER), "");
    const operatorSettings = JSON.stringify({
      enabledPlugins: { "jig@jig": false },
    });
    writeFileSync(join(unmanagedDir, "settings.json"), operatorSettings);
    providerMachine(w, unmanagedDir, { baseUrl });
    const unmanagedId = "20261123T080000Z-abcdef33";
    earlierRecord(w, {
      id: unmanagedId,
      account: "router",
      token: "the-token",
      configDir: unmanagedDir,
      provider: {
        provider: "openrouter",
        harness: "claude-code",
        baseUrl,
        identity,
      },
    });
    const unmanaged = await runWrapper(w, unmanagedId);
    expectSpawnExit(unmanaged, 2);
    expect(unmanaged.stderr).toContain("settings.json");
    expect(readFileSync(join(unmanagedDir, "settings.json"), "utf8")).toBe(
      operatorSettings,
    );
    expect(
      existsSync(join(unmanagedDir, "plugins", "installed_plugins.json")),
    ).toBe(false);
    expect(driveRuns(w)).toHaveLength(1);
  },
  60_000,
);
