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
import { providerIdentity } from "../lib/provider-account.ts";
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
    writeFileSync(join(w.dir, "drive-env"), VAULT);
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
    expectSpawnExit({ exitCode, stdout, stderr }, 0);
    const stage = JSON.parse(
      readFileSync(join(w.dir, "drive-env.json"), "utf8"),
    ) as Record<string, string | null>;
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
    const command = join(w.root, "credential.ts");
    writeFileSync(
      command,
      `process.stdout.write(${JSON.stringify(`${SENTINEL}\n`)});\n`,
    );
    mkdirSync(join(w.home, ".jig"), { recursive: true });
    writeFileSync(
      join(w.home, ".jig", "dispatch.yaml"),
      dump({
        repositories: [{ path: w.repo, stages: ["rearm"] }],
        credential_command: [process.execPath, command],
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
    writeFileSync(join(w.dir, "drive-env"), VAULT);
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
    expectSpawnExit({ exitCode, stdout, stderr }, 0);
    const stage = JSON.parse(
      readFileSync(join(w.dir, "drive-env.json"), "utf8"),
    ) as Record<string, string | null>;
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
    writeFileSync(join(w.dir, "drive-env"), VAULT);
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
    expectSpawnExit({ exitCode, stdout, stderr }, 0);
    const stage = JSON.parse(
      readFileSync(join(w.dir, "drive-env.json"), "utf8"),
    ) as Record<string, string | null>;
    expect(stage[VAULT]).toBeNull();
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
    expectSpawnExit({ exitCode, stdout, stderr }, 2);
    expect(stderr).toContain("the machine file does not read");
    expect(stderr).toContain("nothing started");
    expect(exitWritten(w, id)).toBe(true);
    expect(driveRuns(w)).toEqual([]);
  },
  60_000,
);
