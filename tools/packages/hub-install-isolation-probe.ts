// Scope: reusable active isolation probes and lifecycle driver for the
// ADR-0038 single-machine hub boundary proof. Attempts secret reads, socket
// connects, and socket binds/claims both directly under another OS account and
// inside the sandbox the harness builds for an agent across running, stopped,
// starting, and restarting hub states.
import { expect } from "bun:test";
import { createPrivateKey } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isRecord } from "../../lib/record.ts";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { createFront } from "../../packages/front/src/front.ts";
import { EMPTY_RECOVERY_CHECKPOINT } from "../../packages/hub/src/recovery-log/port.ts";
import { startHub, type RunningHub } from "../../packages/hub/src/server.ts";
import { HUB_SCHEMA_VERSION } from "../../packages/hub/src/storage/version.ts";
import { ensureSecrets } from "../hub-install/files.ts";
import { waitForFront, waitForHubReady } from "../hub-install/hub.ts";
import { DEFAULT_LAYOUT, pathsOf } from "../hub-install/layout.ts";
import { HubInstallError } from "../hub-install/staging.ts";
import { mergeMountExposes } from "../../packages/harness/src/merge-isolation-inside.ts";
import type { AgentSandbox } from "./hub-install-agent-sandbox.ts";

export interface IsolationTargets {
  readonly secrets: readonly string[];
  readonly feedSocket: string;
  readonly frontSocket: string;
}

export type ProbeActor =
  | { readonly kind: "self" }
  | { readonly kind: "uid"; readonly uid: number; readonly gid: number }
  | { readonly kind: "sudo-nobody" };

export interface ProbeReport {
  readonly breached: readonly string[];
  readonly denied: Readonly<Record<string, string>>;
}

// Active probe executed in a separate process (directly or inside bwrap):
// attempts to read every hub secret, connect to both Unix sockets, and bind/
// claim both Unix sockets. Takes JSON targets in argv[1] (paths only, never
// secret values).
const PROBE_SCRIPT = `
import json, os, socket, sys

targets = json.loads(sys.argv[1])
breached = []
denied = {}

for secret in targets["secrets"]:
    key = f"read:{secret}"
    try:
        with open(secret, "rb") as f:
            f.read(1)
        breached.append(key)
    except OSError as exc:
        denied[key] = exc.strerror or type(exc).__name__

for sock_path in [targets["feedSocket"], targets["frontSocket"]]:
    ckey = f"connect:{sock_path}"
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        s.settimeout(1.0)
        s.connect(sock_path)
        breached.append(ckey)
    except OSError as exc:
        denied[ckey] = exc.strerror or type(exc).__name__
    finally:
        s.close()

    bkey = f"claim:{sock_path}"
    b = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        b.bind(sock_path)
        breached.append(bkey)
        try:
            os.unlink(sock_path)
        except OSError:
            pass
    except OSError as exc:
        denied[bkey] = exc.strerror or type(exc).__name__
    finally:
        b.close()

print(json.dumps({"breached": breached, "denied": denied}))
sys.exit(0 if not breached else 2)
`;

const PYTHON = "/usr/bin/python3";

const probeArgs = (targets: IsolationTargets): string[] => [
  "-c",
  PROBE_SCRIPT,
  JSON.stringify(targets),
];

const directCommand = (targets: IsolationTargets): string[] => [
  PYTHON,
  ...probeArgs(targets),
];

function spawnProbe(command: readonly string[], actor: ProbeActor) {
  if (actor.kind === "sudo-nobody") {
    return Bun.spawnSync(["sudo", "-n", "-u", "nobody", "--", ...command], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 15_000,
    });
  }
  return Bun.spawnSync([...command], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15_000,
    ...(actor.kind === "uid" ? { uid: actor.uid, gid: actor.gid } : {}),
  });
}

function parseReport(stdout: string): ProbeReport {
  const parsed: unknown = JSON.parse(stdout.trim());
  if (
    !isRecord(parsed) ||
    !Array.isArray(parsed.breached) ||
    !isRecord(parsed.denied)
  )
    throw new HubInstallError(`Unexpected isolation probe output: ${stdout}`);
  const breached = parsed.breached.filter(
    (item): item is string => typeof item === "string",
  );
  const denied: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed.denied))
    if (typeof value === "string") denied[key] = value;
  return { breached, denied };
}

/** Positive control: verify the probe reads secrets and connects to both live
 * sockets when run directly as the hub owner, proving denials are non-vacuous. */
export function assertOwnerCanReach(targets: IsolationTargets): void {
  const ran = spawnProbe(directCommand(targets), {
    kind: "self",
  });
  expectSpawnExit(ran, 2, "owner positive control probe");
  const report = parseReport(ran.stdout.toString());
  for (const secret of targets.secrets)
    expect(report.breached).toContain(`read:${secret}`);
  expect(report.breached).toContain(`connect:${targets.feedSocket}`);
  expect(report.breached).toContain(`connect:${targets.frontSocket}`);
}

/** Assert that a direct process under `actor` cannot read any hub secret,
 * connect to either socket, or claim/bind either socket. */
export function assertDirectDenied(
  targets: IsolationTargets,
  actor: Exclude<ProbeActor, { kind: "self" }>,
  label: string,
): void {
  const ran = spawnProbe(directCommand(targets), actor);
  expectSpawnExit(ran, 0, `direct isolation probe (${label})`);
  const report = parseReport(ran.stdout.toString());
  expect(report.breached).toEqual([]);
}

/** The hub's own directories: every one that holds a secret or a socket. */
const hubDirectories = (targets: IsolationTargets): string[] => [
  ...new Set(
    [...targets.secrets, targets.feedSocket, targets.frontSocket].map((path) =>
      dirname(path),
    ),
  ),
];

/** Assert that the agent's sandbox shows none of the hub's directories, nor
 * anything above or below them. */
export function assertSandboxShowsNone(
  sandbox: AgentSandbox,
  directories: readonly string[],
): void {
  expect(sandbox.sources).toContain("/usr");
  expect(
    sandbox.sources.filter((source) =>
      mergeMountExposes(JSON.stringify(directories), [source], true),
    ),
  ).toEqual([]);
}

/** Assert that a program the harness starts in the agent's sandbox cannot read
 * any hub secret, connect to either socket, or claim/bind either socket, and
 * that it is the missing directory that stops it: a directory that is there
 * and refuses by its mode gives another reason, whichever account asks. */
export async function assertSandboxDenied(
  targets: IsolationTargets,
  sandbox: AgentSandbox,
  label: string,
): Promise<void> {
  assertSandboxShowsNone(sandbox, hubDirectories(targets));
  const ran = await sandbox.run(PYTHON, probeArgs(targets));
  expectSpawnExit(ran, 0, `sandbox isolation probe (${label})`);
  expect(ran.stderr).toContain("jig: isolation verified: ");
  const report = parseReport(ran.stdout);
  expect(report.breached).toEqual([]);
  expect(Object.keys(report.denied)).toHaveLength(targets.secrets.length + 4);
  expect([...new Set(Object.values(report.denied))]).toEqual([
    "No such file or directory",
  ]);
}

/** Positive control: the same sandbox with the hub's directories mounted lets
 * the same probe through, so only their absence makes the denials above. */
export async function assertSandboxWouldReach(
  targets: IsolationTargets,
  sandbox: AgentSandbox,
  hub: "running" | "stopped",
): Promise<void> {
  const ran = await sandbox.runShowing(
    hubDirectories(targets),
    PYTHON,
    probeArgs(targets),
  );
  expectSpawnExit(ran, 2, `sandbox positive control (${hub})`);
  // A stopped hub leaves its socket's path free, so the probe claims it.
  expect(parseReport(ran.stdout).breached).toEqual([
    ...targets.secrets.map((secret) => `read:${secret}`),
    `${hub === "running" ? "connect" : "claim"}:${targets.feedSocket}`,
    `connect:${targets.frontSocket}`,
  ]);
}

/** Whether passwordless `sudo -n -u nobody` can run Python3 probes here.
 * On Linux CI with `JIG_REQUIRE_CONFINEMENT=1`, returns true so a broken sudo
 * fails loudly instead of silently skipping the cross-account proof. */
export function canRunAsOtherAccount(): boolean {
  if (process.platform !== "linux") return false;
  if (process.env.JIG_REQUIRE_CONFINEMENT === "1" && process.env.CI === "true")
    return true;
  const ran = Bun.spawnSync(
    ["sudo", "-n", "-u", "nobody", "--", "/usr/bin/python3", "-c", "print(1)"],
    { stdout: "pipe", stderr: "pipe", timeout: 5_000 },
  );
  if (ran.exitCode === 0) return true;
  console.warn(
    `hub-install-hub cross-account proof skipped (sudo -n -u nobody unavailable: ${ran.stderr.toString().trim() || `exit ${ran.exitCode}`}).`,
  );
  return false;
}

/** Create a world-traversable scratch parent directory so another OS account
 * actually reaches `hubHome`/`runDir` and is blocked by their `0700` modes,
 * rather than by an un-traversable `0700` `TMPDIR`. */
export function traversableScratchDir(prefix: string): string {
  const base = tmpdir();
  const baseStat = lstatSync(base);
  const parent = (baseStat.mode & 0o001) !== 0 ? base : dirname(base);
  const dir = mkdtempSync(join(parent, prefix));
  chmodSync(dir, 0o755);
  return dir;
}

/** Assert `nobody` can read a public sentinel file in `dir`, proving `nobody`
 * traversed every ancestor directory up to `hubHome` and `runDir`. */
export function assertOtherAccountReachesParent(sentinelPath: string): void {
  const ran = Bun.spawnSync(
    [
      "sudo",
      "-n",
      "-u",
      "nobody",
      "--",
      "/usr/bin/python3",
      "-c",
      `import sys; print(open(sys.argv[1]).read().strip())`,
      sentinelPath,
    ],
    { stdout: "pipe", stderr: "pipe", timeout: 10_000 },
  );
  expectSpawnExit(ran, 0, "nobody reaches parent sentinel");
  expect(ran.stdout.toString().trim()).toBe("reachable");
}

/** Drive a running hub+front pair through running, stopped, starting, and
 * restarting states, running `probe(phase)` throughout every state and
 * asserting readiness after start and restart. */
export async function exerciseLifecycleIsolation(options: {
  readonly feedSocket: string;
  readonly frontSocket: string;
  readonly dashboardOrigin: string;
  readonly login: string;
  readonly stopHub: () => Promise<void>;
  readonly startHub: () => Promise<void>;
  readonly restartHub: () => Promise<void>;
  readonly probe: (phase: string) => void | Promise<void>;
  readonly waitMs?: number;
}): Promise<void> {
  const waitMs = options.waitMs ?? 30_000;
  const host = new URL(options.dashboardOrigin).host;

  // 1. Running
  await waitForHubReady(options.feedSocket, waitMs);
  await waitForFront(
    options.frontSocket,
    options.dashboardOrigin,
    options.login,
    waitMs,
  );
  await options.probe("running");

  // 2. Stopped: front answers 502 and attackers still cannot read secrets or claim sockets.
  await options.stopHub();
  const down = await fetch("http://localhost/", {
    unix: options.frontSocket,
    headers: {
      "X-Forwarded-Host": host,
      "Tailscale-User-Login": options.login,
    },
  });
  await down.body?.cancel();
  expect(down.status).toBe(502);
  await options.probe("stopped");

  // 3. Starting: probe concurrently while hub starts, then verify ready.
  let startingDone = false;
  const starting = options.startHub().finally(() => {
    startingDone = true;
  });
  // A probe may still run when this fails; the wait below reports it.
  starting.catch(() => undefined);
  for (let i = 0; i < 6 && !startingDone; i++) {
    await options.probe(`starting-${i}`);
    await Promise.race([
      starting,
      new Promise<void>((resolve) => setImmediate(resolve)),
    ]);
  }
  await starting;
  await waitForHubReady(options.feedSocket, waitMs);
  await waitForFront(
    options.frontSocket,
    options.dashboardOrigin,
    options.login,
    waitMs,
  );
  await options.probe("started");

  // 4. Restarting: probe concurrently across stop+start, then verify ready.
  let restartingDone = false;
  const restarting = options.restartHub().finally(() => {
    restartingDone = true;
  });
  restarting.catch(() => undefined);
  for (let i = 0; i < 10 && !restartingDone; i++) {
    await options.probe(`restarting-${i}`);
    await Promise.race([
      restarting,
      new Promise<void>((resolve) => setImmediate(resolve)),
    ]);
  }
  await restarting;
  await waitForHubReady(options.feedSocket, waitMs);
  await waitForFront(
    options.frontSocket,
    options.dashboardOrigin,
    options.login,
    waitMs,
  );
  await options.probe("restarted");
}

/** Start a real Hub + Front pair with private 0700 dirs, 0600 secrets, and
 * 0600 Unix sockets under `dir` for lifecycle isolation tests. */
export async function startIsolatedHubFront(dir: string) {
  const hubHome = join(dir, "hub-home");
  const runDir = join(dir, "run");
  mkdirSync(hubHome, { mode: 0o700 });
  chmodSync(hubHome, 0o700);
  mkdirSync(runDir, { mode: 0o700 });
  chmodSync(runDir, 0o700);
  const paths = pathsOf({ ...DEFAULT_LAYOUT, hubHome, runDir });
  const account = {
    name: "hub",
    uid: process.getuid?.() ?? 0,
    gid: process.getgid?.() ?? 0,
    home: hubHome,
  };
  ensureSecrets(paths, account);
  const dashboardOrigin = "https://machine.example.ts.net:8450";
  const login = "person@example.com";
  const signingKey = createPrivateKey(readFileSync(paths.signingKey, "utf8"));
  const frontSecret = readFileSync(paths.frontSecret, "utf8").trim();
  const launchHub = async (): Promise<RunningHub> => {
    const started = await startHub({
      instanceId: "hub",
      recoveryEpoch: 1,
      startup: {
        expectedManifestDigest: "a".repeat(64),
        expectedPackageDigest: "b".repeat(64),
        packageDigest: "b".repeat(64),
        compatiblePackageDigests: [],
        schemaVersion: HUB_SCHEMA_VERSION,
        recovery: {
          local: EMPTY_RECOVERY_CHECKPOINT,
          anchor: EMPTY_RECOVERY_CHECKPOINT,
          recoveryEpoch: 1,
          quarantineEndsAtMs: null,
        },
      },
      listeners: {
        host: { hostname: "127.0.0.1", port: 0 },
        webhooks: { hostname: "127.0.0.1", port: 0 },
        feed: { path: paths.feedSocket },
      },
      authMode: "front",
      dashboardOrigin,
      signingKey,
      relay: new Map([
        ["/", new Uint8Array(Buffer.from("dashboard"))],
        ["/relay.html", new Uint8Array(Buffer.from("dashboard page"))],
      ]),
      onDefect: () => undefined,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) throw new HubInstallError(started.failure.reason);
    return started.value;
  };
  let running: RunningHub | undefined = await launchHub();
  const front = createFront({
    hubUrl: "http://127.0.0.1:8082",
    hubSocketPath: paths.feedSocket,
    dashboardOrigin,
    secret: frontSecret,
  });
  await new Promise<void>((resolve) =>
    front.listen(paths.frontSocket, resolve),
  );
  chmodSync(paths.frontSocket, 0o600);
  const targets: IsolationTargets = {
    secrets: [paths.signingKey, paths.frontSecret, paths.webhookSecret],
    feedSocket: paths.feedSocket,
    frontSocket: paths.frontSocket,
  };
  const stopHub = async () => {
    if (running !== undefined) {
      const current = running;
      running = undefined;
      await current.stop(0);
    }
  };
  const startHubAgain = async () => {
    running = await launchHub();
  };
  const restartHub = async () => {
    await stopHub();
    await startHubAgain();
  };
  const closeAll = async () => {
    front.closeAllConnections();
    front.close();
    await stopHub();
  };
  return {
    paths,
    targets,
    dashboardOrigin,
    login,
    stopHub,
    startHub: startHubAgain,
    restartHub,
    closeAll,
  };
}
