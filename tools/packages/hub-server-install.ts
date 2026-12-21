import { createPublicKey, generateKeyPairSync } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HubListener } from "../../packages/hub/src/server/types.ts";
import {
  expectSpawnExit,
  expectSpawnExited,
} from "../../lib/test-helpers/expect-spawn-exit.ts";
import { withFileLock } from "../../plugin/shared/file-lock.ts";
import { installEnv } from "./artifact-check.ts";
import { buildPackage } from "./build-package.ts";
import {
  HubFixtureError,
  type RunningScenario,
  type SentMessage,
  type StartupScenario,
  type UnsafeScenario,
} from "./hub-server-data.ts";
import { HubInbox, INBOX_WAITS, within } from "./hub-server-inbox.ts";
import { OUTPUTS_MANIFEST } from "./inputs.ts";

const root = join(import.meta.dirname, "..", "..");

const protocol = join(root, "packages", "protocol");

function protocolComplete(): boolean {
  const generated = join(protocol, "generated");
  const manifest = join(generated, OUTPUTS_MANIFEST);
  if (!existsSync(manifest)) return false;
  const outputs: unknown = JSON.parse(readFileSync(manifest, "utf8"));
  return (
    Array.isArray(outputs) &&
    outputs.every(
      (file) => typeof file === "string" && existsSync(join(generated, file)),
    )
  );
}

async function withProtocolLock(body: () => Promise<void>): Promise<void> {
  const locked = await withFileLock(protocol, body, {
    root: join(root, "node_modules", ".cache"),
    name: "test-protocol",
    waitMs: 35_000,
  });
  if (locked === null)
    throw new HubFixtureError("Timed out waiting for protocol generation");
}

/** Generate the protocol when the checkout has none. */
export async function prepareProtocol(): Promise<void> {
  if (protocolComplete()) return;
  await withProtocolLock(async () => {
    if (!protocolComplete()) await generateProtocolFiles();
  });
}

/** Generate the protocol from the checkout as it is. */
export async function generateProtocol(): Promise<void> {
  await withProtocolLock(generateProtocolFiles);
}

async function generateProtocolFiles(): Promise<void> {
  const generator = Bun.spawn(
    [process.execPath, "--no-env-file", "--no-install", "scripts/generate.ts"],
    {
      cwd: protocol,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    },
  );
  await expectSpawnExited(
    generator,
    0,
    "generate the protocol for the Hub install",
  );
}

type SpawnConfig = ReturnType<typeof spawnConfig>;

function spawnConfig(scratch: string, digest: string, publicKey: string) {
  return {
    cwd: scratch,
    env: {
      ...installEnv(scratch, join(scratch, "denied.log")),
      JIG_TEST_PACKAGE_DIGEST: digest,
      JIG_TEST_HOST_PUBLIC_KEY: publicKey,
    },
    stdout: "pipe" as const,
    stderr: "pipe" as const,
  };
}

const hubCommand = (scenario: StartupScenario) => [
  process.execPath,
  "--no-env-file",
  "--no-install",
  "hub-server-fixture.ts",
  scenario,
];

async function startInstalled(scenario: RunningScenario, config: SpawnConfig) {
  const inbox = new HubInbox();
  const child = Bun.spawn(hubCommand(scenario), {
    ...config,
    ipc: (sent: SentMessage) => inbox.deliver(sent),
  });
  const diagnostics = Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]).then(([stdout, stderr, exitCode]) => ({ stdout, stderr, exitCode }));

  const ended = async (awaited: string): Promise<never> => {
    const result = await diagnostics;
    expectSpawnExit(result, 0, `installed Hub exited before ${awaited}`);
    throw new HubFixtureError(
      `the installed Hub exited before sending ${awaited}`,
    );
  };

  const ready = await inbox.receive("ready", ended).catch(async (error) => {
    if (child.exitCode === null) child.kill("SIGKILL");
    await diagnostics;
    throw error;
  });
  const hubKey = createPublicKey({
    key: Buffer.from(ready.hubPublicKey, "base64url"),
    format: "der",
    type: "spki",
  });
  return {
    bindAttempts: ready.bindAttempts,
    addresses: ready.listeners,
    hubKey,
    address(listener: HubListener): URL {
      const address = ready.listeners[listener];
      if (!address)
        throw new HubFixtureError(`the ${listener} listener is inactive`);
      return new URL(address);
    },
    dispatch: (id: string) =>
      inbox.receive("dispatch", ended, (message) => message.id === id),
    incoming: (id: string) =>
      inbox.receive("request", ended, (message) => message.id === id),
    cancelled: (id: string) =>
      inbox.receive("cancelled", ended, (message) => message.id === id),
    /**
     * Releases the requests held now. Await it: a release still on its way
     * also releases whatever the next request holds.
     */
    async release() {
      child.send("release");
      await inbox.receive("released", ended);
    },
    /** Moves the Hub's clock; the Hub reads it on its next request. */
    async setClock(nowMs: number) {
      child.send({ clock: nowMs });
      await inbox.receive(
        "clock-set",
        ended,
        (message) => message.nowMs === nowMs,
      );
    },
    async statistics() {
      child.send("statistics");
      return (await inbox.receive("statistics", ended)).statistics;
    },
    async stop() {
      try {
        if (child.exitCode === null) child.send("stop");
        const stopped = await within(diagnostics, INBOX_WAITS.messageMs);
        if (stopped === undefined)
          throw new HubFixtureError(
            "timed out waiting for installed Hub shutdown",
          );
        expectSpawnExit(stopped, 0, "installed Hub shutdown");
      } finally {
        if (child.exitCode === null) child.kill("SIGKILL");
        await diagnostics;
      }
    },
  };
}

export async function installHub() {
  const scratch = realpathSync.native(
    mkdtempSync(join(tmpdir(), "jig-hub-server-")),
  );
  const close = () => rmSync(scratch, { recursive: true, force: true });
  try {
    await prepareProtocol();
    const artifact = await buildPackage(
      root,
      "packages/hub",
      join(scratch, "installed"),
    );
    for (const support of ["hub-server-fixture.ts", "hub-server-data.ts"])
      copyFileSync(join(import.meta.dirname, support), join(scratch, support));
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const config = spawnConfig(
      scratch,
      artifact.digest,
      publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
    );
    return {
      close,
      hostKey: privateKey,
      digest: artifact.digest,
      start: (scenario: RunningScenario) => startInstalled(scenario, config),
      unsafeStartup(scenario: UnsafeScenario) {
        return Bun.spawnSync(hubCommand(scenario), {
          ...config,
          timeout: INBOX_WAITS.messageMs,
        });
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}
