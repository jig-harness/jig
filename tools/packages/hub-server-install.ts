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
import { installEnv } from "./artifact-check.ts";
import { buildPackage } from "./build-package.ts";
import {
  type FixtureMessage,
  HubFixtureError,
  type RunningScenario,
  type StartupScenario,
  type UnsafeScenario,
} from "./hub-server-data.ts";
import { OUTPUTS_MANIFEST } from "./inputs.ts";

const root = join(import.meta.dirname, "..", "..");
const deadlineMs = 5_000;

async function prepareProtocol(): Promise<void> {
  const protocol = join(root, "packages", "protocol");
  const generated = join(protocol, "generated");
  const manifest = join(generated, OUTPUTS_MANIFEST);
  if (existsSync(manifest)) {
    const outputs: unknown = JSON.parse(readFileSync(manifest, "utf8"));
    if (
      Array.isArray(outputs) &&
      outputs.every(
        (file) => typeof file === "string" && existsSync(join(generated, file)),
      )
    )
      return;
  }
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

function withDeadline<T>(result: Promise<T>, purpose: string): Promise<T> {
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(
    () =>
      deadline.reject(new HubFixtureError(`timed out waiting for ${purpose}`)),
    deadlineMs,
  );
  return Promise.race([result, deadline.promise]).finally(() =>
    clearTimeout(timer),
  );
}

type MessageType = FixtureMessage["type"];
type MessageOf<T extends MessageType> = Extract<FixtureMessage, { type: T }>;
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
  const messages: FixtureMessage[] = [];
  let onMessage: (() => void) | undefined;
  const child = Bun.spawn(hubCommand(scenario), {
    ...config,
    ipc(message: FixtureMessage) {
      messages.push(message);
      onMessage?.();
    },
  });
  const diagnostics = Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]).then(([stdout, stderr, exitCode]) => ({ stdout, stderr, exitCode }));

  async function receive<T extends MessageType>(
    type: T,
    matches: (message: MessageOf<T>) => boolean = () => true,
  ): Promise<MessageOf<T>> {
    const queued = Promise.withResolvers<MessageOf<T>>();
    const readQueue = () => {
      const index = messages.findIndex(
        (message) => message.type === type && matches(message as MessageOf<T>),
      );
      if (index >= 0)
        queued.resolve(messages.splice(index, 1)[0] as MessageOf<T>);
    };
    onMessage = readQueue;
    readQueue();
    try {
      return await withDeadline(
        Promise.race([
          queued.promise,
          diagnostics.then((result) => {
            expectSpawnExit(result, 0, `installed Hub exited before ${type}`);
            throw new HubFixtureError(
              `the installed Hub exited before sending ${type}`,
            );
          }),
        ]),
        `installed Hub ${type}`,
      );
    } finally {
      onMessage = undefined;
    }
  }

  let ready: MessageOf<"ready">;
  try {
    ready = await receive("ready");
  } catch (error) {
    if (child.exitCode === null) child.kill("SIGKILL");
    await diagnostics;
    throw error;
  }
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
      receive("dispatch", (message) => message.id === id),
    incoming: (id: string) =>
      receive("request", (message) => message.id === id),
    cancelled: (id: string) =>
      receive("cancelled", (message) => message.id === id),
    release: () => child.send("release"),
    async statistics() {
      child.send("statistics");
      return (await receive("statistics")).statistics;
    },
    async stop() {
      try {
        if (child.exitCode === null) child.send("stop");
        expectSpawnExit(
          await withDeadline(diagnostics, "installed Hub shutdown"),
          0,
          "installed Hub shutdown",
        );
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
          timeout: deadlineMs,
        });
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}
