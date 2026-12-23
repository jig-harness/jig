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
import {
  startHub,
  type HubOptions,
  type RunningHub,
} from "../../packages/hub/src/server.ts";
import { HUB_SCHEMA_VERSION } from "../../packages/hub/src/storage/version.ts";
import { writeWhole } from "../hub-install/commands.ts";
import { ensureSecrets } from "../hub-install/files.ts";
import { waitForFront, waitForHubReady } from "../hub-install/hub.ts";
import { DEFAULT_LAYOUT, pathsOf } from "../hub-install/layout.ts";
import { HubInstallError } from "../hub-install/staging.ts";
import { mergeMountExposes } from "../../packages/harness/src/merge-isolation-inside.ts";
import type {
  AgentSandbox,
  SpawnedSandboxProgram,
} from "./hub-install-agent-sandbox.ts";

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
// secret values), and optional "--wait" in argv[2] to arm the process until
// stdin releases the access attempts inside an external transition.
const PROBE_SCRIPT = `
import json, os, socket, sys

targets = json.loads(sys.argv[1])
if len(sys.argv) > 2 and sys.argv[2] == "--wait":
    sys.stdout.write("ARMED\\n")
    sys.stdout.flush()
    sys.stdin.readline()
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

const PROBE_TIMEOUT_MS = 15_000;

export interface ArmedProbe {
  /** Release the armed probe to execute its access attempts now, verify every
   * denial, and wait for the process to exit. */
  release(label: string): Promise<void>;
  /** Terminate an armed probe that will not be released. */
  cancel(): Promise<void>;
}

const probeArgs = (targets: IsolationTargets, wait = false): string[] => [
  "-c",
  PROBE_SCRIPT,
  JSON.stringify(targets),
  ...(wait ? ["--wait"] : []),
];

const directCommand = (targets: IsolationTargets, wait = false): string[] => [
  PYTHON,
  ...probeArgs(targets, wait),
];

function spawnProbe(command: readonly string[], actor: ProbeActor) {
  if (actor.kind === "sudo-nobody") {
    return Bun.spawnSync(["sudo", "-n", "-u", "nobody", "--", ...command], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: PROBE_TIMEOUT_MS,
    });
  }
  return Bun.spawnSync([...command], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: PROBE_TIMEOUT_MS,
    ...(actor.kind === "uid" ? { uid: actor.uid, gid: actor.gid } : {}),
  });
}

function spawnDirectAsync(
  command: readonly string[],
  actor: ProbeActor,
): SpawnedSandboxProgram {
  const argv =
    actor.kind === "sudo-nobody"
      ? ["sudo", "-n", "-u", "nobody", "--", ...command]
      : [...command];
  const child = Bun.spawn(argv, {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    ...(actor.kind === "uid" ? { uid: actor.uid, gid: actor.gid } : {}),
  });
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    exited: child.exited,
    kill: () => {
      child.kill();
    },
  };
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new HubInstallError(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

interface ProbeReader {
  read(): Promise<{ done: boolean; value?: Uint8Array | undefined }>;
  cancel(): Promise<void>;
}

async function readArmedBanner(reader: ProbeReader): Promise<string> {
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (value) buffer += decoder.decode(value, { stream: true });
    const nl = buffer.indexOf("\n");
    if (nl >= 0) {
      const line = buffer.slice(0, nl).trim();
      if (line !== "ARMED")
        throw new HubInstallError(
          `Expected ARMED banner from isolation probe, got: ${line}`,
        );
      return buffer.slice(nl + 1);
    }
    if (done)
      throw new HubInstallError(
        `Isolation probe exited before arming (stdout: ${buffer.trim()})`,
      );
  }
}

async function readRestOfStream(
  reader: ProbeReader,
  prefix: string,
): Promise<string> {
  const decoder = new TextDecoder("utf-8");
  let text = prefix;
  for (;;) {
    const { done, value } = await reader.read();
    if (value) text += decoder.decode(value, { stream: true });
    if (done) {
      text += decoder.decode();
      return text;
    }
  }
}

async function armProbeProcess(
  child: SpawnedSandboxProgram,
  verify: (
    ran: { exitCode: number; stdout: string; stderr: string },
    label: string,
  ) => void,
): Promise<ArmedProbe> {
  const stderrPromise = new Response(child.stderr).text();
  const reader = child.stdout.getReader();
  let settled = false;
  const terminate = async () => {
    if (settled) return;
    settled = true;
    try {
      child.kill();
    } catch {
      // Child already exited.
    }
    await reader.cancel().catch(() => undefined);
    await child.exited.catch(() => undefined);
    await stderrPromise.catch(() => undefined);
  };
  let prefix: string;
  try {
    prefix = await withTimeout(
      readArmedBanner(reader),
      PROBE_TIMEOUT_MS,
      "Isolation probe did not arm before deadline",
    );
  } catch (error) {
    await terminate();
    throw error;
  }
  return {
    release: async (label) => {
      if (settled)
        throw new HubInstallError(`Armed probe (${label}) already settled`);
      settled = true;
      try {
        child.stdin.write("\n");
        await child.stdin.end();
        const [stdout, stderr, exitCode] = await withTimeout(
          Promise.all([
            readRestOfStream(reader, prefix),
            stderrPromise,
            child.exited,
          ]),
          PROBE_TIMEOUT_MS,
          `Armed isolation probe (${label}) did not exit before deadline`,
        );
        verify({ exitCode, stdout, stderr }, label);
      } catch (error) {
        try {
          child.kill();
        } catch {
          // Child already exited.
        }
        await reader.cancel().catch(() => undefined);
        await child.exited.catch(() => undefined);
        await stderrPromise.catch(() => undefined);
        throw error;
      }
    },
    cancel: terminate,
  };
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

function verifyDirectDeniedResult(
  targets: IsolationTargets,
  ran: {
    exitCode: number | null;
    stdout: string | Buffer;
    stderr: string | Buffer;
  },
  label: string,
): void {
  expectSpawnExit(ran, 0, `direct isolation probe (${label})`);
  const report = parseReport(
    typeof ran.stdout === "string" ? ran.stdout : ran.stdout.toString(),
  );
  expect(report.breached).toEqual([]);
  expect(Object.keys(report.denied)).toHaveLength(targets.secrets.length + 4);
}

/** Assert that a direct process under `actor` cannot read any hub secret,
 * connect to either socket, or claim/bind either socket. */
export function assertDirectDenied(
  targets: IsolationTargets,
  actor: Exclude<ProbeActor, { kind: "self" }>,
  label: string,
): void {
  const ran = spawnProbe(directCommand(targets), actor);
  verifyDirectDeniedResult(targets, ran, label);
}

/** Pre-start a direct isolation probe under `actor` and hold it right before
 * its access attempts so an external transition can release it inside the
 * transition window. */
export function armDirectProbe(
  targets: IsolationTargets,
  actor: ProbeActor,
): Promise<ArmedProbe> {
  return armProbeProcess(
    spawnDirectAsync(directCommand(targets, true), actor),
    (ran, label) => verifyDirectDeniedResult(targets, ran, label),
  );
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

function verifySandboxDeniedResult(
  targets: IsolationTargets,
  ran: { exitCode: number; stdout: string; stderr: string },
  label: string,
): void {
  expectSpawnExit(ran, 0, `sandbox isolation probe (${label})`);
  expect(ran.stderr).toContain("jig: isolation verified: ");
  const report = parseReport(ran.stdout);
  expect(report.breached).toEqual([]);
  expect(Object.keys(report.denied)).toHaveLength(targets.secrets.length + 4);
  expect([...new Set(Object.values(report.denied))]).toEqual([
    "No such file or directory",
  ]);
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
  verifySandboxDeniedResult(targets, ran, label);
}

/** Pre-start an isolated sandbox probe (bubblewrap + harness check + Python)
 * and pause it right before its access attempts so an external transition can
 * trigger them within milliseconds inside the transition window. */
export function armSandboxProbe(
  targets: IsolationTargets,
  sandbox: AgentSandbox,
): Promise<ArmedProbe> {
  assertSandboxShowsNone(sandbox, hubDirectories(targets));
  return armProbeProcess(
    sandbox.spawn(PYTHON, probeArgs(targets, true)),
    (ran, label) => verifySandboxDeniedResult(targets, ran, label),
  );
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

export type HubServiceState = "ready" | "not-ready" | "down";

export type LifecycleStage =
  | "running"
  | "stopped"
  | "starting"
  | "started"
  | "restarting"
  | "restarted";

export interface LifecycleProbeObservation {
  readonly phase: string;
  readonly stage: LifecycleStage;
  readonly stateBefore: HubServiceState;
  readonly stateAfter: HubServiceState;
  readonly confirmedInTransition: boolean;
}

export interface LifecycleIsolationReport {
  readonly observations: readonly LifecycleProbeObservation[];
  readonly confirmedTransitions: {
    readonly starting: number;
    readonly restarting: number;
  };
}

/** Callback invoked by `startHub` and `restartHub` while the hub is actively
 * transitioning so the lifecycle driver can observe state before and after
 * each probe and confirm the attempt ran inside the transition. */
export type TransitionCheckpoint = (subphase?: string) => Promise<void>;

/** Probe the hub's local `/ready` endpoint over its private Unix feed socket
 * to record the actual service state at an instant in time. */
export async function observeHubReadiness(
  feedSocket: string,
): Promise<HubServiceState> {
  try {
    const answer = await fetch("http://localhost/ready", {
      unix: feedSocket,
      signal: AbortSignal.timeout(2_000),
    });
    await answer.body?.cancel();
    return answer.status === 200 ? "ready" : "not-ready";
  } catch {
    return "down";
  }
}

/** Drive a running hub+front pair through running, stopped, starting, and
 * restarting states, coordinating each transition with `probe(phase)` so
 * actual service state is recorded before and after every attempt and at least
 * one probe completes inside each transition. */
export async function exerciseLifecycleIsolation(options: {
  readonly feedSocket: string;
  readonly frontSocket: string;
  readonly dashboardOrigin: string;
  readonly login: string;
  readonly stopHub: () => Promise<void>;
  readonly startHub: (onTransition: TransitionCheckpoint) => Promise<void>;
  readonly restartHub: (onTransition: TransitionCheckpoint) => Promise<void>;
  readonly probe: (phase: string) => void | Promise<void>;
  readonly waitMs?: number;
}): Promise<LifecycleIsolationReport> {
  const waitMs = options.waitMs ?? 30_000;
  const host = new URL(options.dashboardOrigin).host;
  const observations: LifecycleProbeObservation[] = [];

  const recordSteadyProbe = async (
    stage: "running" | "stopped" | "started" | "restarted",
    expectedState: HubServiceState,
  ): Promise<void> => {
    const stateBefore = await observeHubReadiness(options.feedSocket);
    expect(stateBefore).toBe(expectedState);
    await options.probe(stage);
    const stateAfter = await observeHubReadiness(options.feedSocket);
    expect(stateAfter).toBe(expectedState);
    observations.push({
      phase: stage,
      stage,
      stateBefore,
      stateAfter,
      confirmedInTransition: false,
    });
  };

  const runCoordinatedTransition = async (
    stage: "starting" | "restarting",
    runTransition: (onTransition: TransitionCheckpoint) => Promise<void>,
  ): Promise<number> => {
    let transitionDone = false;
    let confirmed = 0;
    let index = 0;
    const pending: Promise<void>[] = [];
    const checkpoint: TransitionCheckpoint = (subphase) => {
      const attempt = (async () => {
        const label = subphase ? `${stage}-${subphase}` : `${stage}-${index++}`;
        const doneBefore = transitionDone;
        const stateBefore = await observeHubReadiness(options.feedSocket);
        await options.probe(label);
        const stateAfter = await observeHubReadiness(options.feedSocket);
        const doneAfter = transitionDone;
        const confirmedInTransition =
          !doneBefore &&
          !doneAfter &&
          stateBefore !== "ready" &&
          stateAfter !== "ready";
        observations.push({
          phase: label,
          stage,
          stateBefore,
          stateAfter,
          confirmedInTransition,
        });
        if (confirmedInTransition) confirmed++;
      })();
      pending.push(attempt);
      return attempt;
    };
    try {
      await runTransition(checkpoint);
    } finally {
      transitionDone = true;
      await Promise.allSettled(pending);
    }
    return confirmed;
  };

  // 1. Running
  await waitForHubReady(options.feedSocket, waitMs);
  await waitForFront(
    options.frontSocket,
    options.dashboardOrigin,
    options.login,
    waitMs,
  );
  await recordSteadyProbe("running", "ready");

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
  await recordSteadyProbe("stopped", "down");

  // 3. Starting: hold the hub in its starting transition while probing, then verify ready.
  const startingConfirmed = await runCoordinatedTransition(
    "starting",
    options.startHub,
  );
  expect(startingConfirmed).toBeGreaterThanOrEqual(1);
  await waitForHubReady(options.feedSocket, waitMs);
  await waitForFront(
    options.frontSocket,
    options.dashboardOrigin,
    options.login,
    waitMs,
  );
  await recordSteadyProbe("started", "ready");

  // 4. Restarting: probe inside the restart transition across stop+start, then verify ready.
  const restartingConfirmed = await runCoordinatedTransition(
    "restarting",
    options.restartHub,
  );
  expect(restartingConfirmed).toBeGreaterThanOrEqual(1);
  await waitForHubReady(options.feedSocket, waitMs);
  await waitForFront(
    options.frontSocket,
    options.dashboardOrigin,
    options.login,
    waitMs,
  );
  await recordSteadyProbe("restarted", "ready");

  return {
    observations,
    confirmedTransitions: {
      starting: startingConfirmed,
      restarting: restartingConfirmed,
    },
  };
}

function startupAuthority(
  isReady: () => boolean,
): NonNullable<HubOptions["authority"]> {
  return {
    fence: { instanceId: "hub", coordinatorFenceToken: 1, recoveryEpoch: 1 },
    quarantine: () => ({ active: false, endsAtMs: null }),
    ready: async () => isReady(),
    sign: async (emit) => ({ ok: true as const, value: emit() }),
    signAdmission: async (receipt, emit) => ({
      ok: true as const,
      value: emit(receipt),
    }),
    signReservation: async (_reservationId, emit) => ({
      ok: true as const,
      value: emit(),
    }),
  };
}

/** Write a fixture GitHub source token as a private file of the hub's account,
 * where the next installer step keeps the real ones, and return its path. The
 * isolation proof probes it with the hub's own secrets. */
export function writeFixtureSourceToken(
  hubHome: string,
  owner: { readonly uid: number; readonly gid: number },
): string {
  const path = join(hubHome, "github-token");
  writeWhole(path, "fixture-source-token-not-a-secret\n", {
    mode: 0o600,
    uid: owner.uid,
    gid: owner.gid,
  });
  return path;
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
  const sourceToken = writeFixtureSourceToken(hubHome, account);
  const dashboardOrigin = "https://machine.example.ts.net:8450";
  const login = "person@example.com";
  const signingKey = createPrivateKey(readFileSync(paths.signingKey, "utf8"));
  const frontSecret = readFileSync(paths.frontSecret, "utf8").trim();
  let hubReady = true;
  const authority = startupAuthority(() => hubReady);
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
      authority,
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
    secrets: [
      paths.signingKey,
      paths.frontSecret,
      paths.webhookSecret,
      sourceToken,
    ],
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
  const startHubAgain = async (onTransition?: TransitionCheckpoint) => {
    hubReady = false;
    running = await launchHub();
    if (onTransition !== undefined) await onTransition("not-ready");
    hubReady = true;
  };
  const restartHub = async (onTransition?: TransitionCheckpoint) => {
    await stopHub();
    if (onTransition !== undefined) await onTransition("stopped");
    hubReady = false;
    running = await launchHub();
    if (onTransition !== undefined) await onTransition("starting");
    hubReady = true;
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

/** Assert that an in-process `startIsolatedHubFront` lifecycle report
 * confirmed at least one probe inside `starting` (`not-ready`) and probes
 * covering both the socket-absent (`down`) and new-hub startup (`not-ready`)
 * windows of `restarting`. */
export function assertIsolatedLifecycleReport(
  report: LifecycleIsolationReport,
): void {
  expect(report.confirmedTransitions.starting).toBeGreaterThanOrEqual(1);
  expect(report.confirmedTransitions.restarting).toBeGreaterThanOrEqual(2);
  expect(
    report.observations.some(
      (obs) =>
        obs.stage === "starting" &&
        obs.confirmedInTransition &&
        obs.stateBefore === "not-ready" &&
        obs.stateAfter === "not-ready",
    ),
  ).toBe(true);
  expect(
    report.observations.some(
      (obs) =>
        obs.stage === "restarting" &&
        obs.confirmedInTransition &&
        obs.stateBefore === "down" &&
        obs.stateAfter === "down",
    ),
  ).toBe(true);
  expect(
    report.observations.some(
      (obs) =>
        obs.stage === "restarting" &&
        obs.confirmedInTransition &&
        obs.stateBefore === "not-ready" &&
        obs.stateAfter === "not-ready",
    ),
  ).toBe(true);
}

/** Wait until the hub's `/ready` probe reports a non-ready state (down or
 * not-ready), confirming an external restart has entered its transition.
 * Surfaces an early error from `failed` instead of waiting for the full deadline. */
async function waitUntilNotReady(
  feedSocket: string,
  waitMs: number,
  failed: Promise<never>,
): Promise<void> {
  const deadline = performance.now() + waitMs;
  for (;;) {
    const state = await Promise.race([observeHubReadiness(feedSocket), failed]);
    if (state !== "ready") return;
    if (performance.now() >= deadline)
      throw new HubInstallError(
        `The hub stayed ready throughout restart (${waitMs}ms)`,
      );
    await Promise.race([Bun.sleep(5), failed]);
  }
}

/** Coordinate `systemctl` stop/start/restart transitions with pre-armed direct
 * and sandbox probes so access attempts execute in milliseconds while the
 * external service is confirmed non-ready inside each transition. */
export function systemdLifecycleControls(options: {
  readonly unit: string;
  readonly feedSocket: string;
  readonly targets: IsolationTargets;
  readonly actor: Exclude<ProbeActor, { kind: "self" }>;
  readonly sandbox: AgentSandbox;
  readonly waitMs?: number;
}) {
  const waitMs = options.waitMs ?? 30_000;
  let pendingArmed:
    | { readonly direct: ArmedProbe; readonly sandbox: ArmedProbe }
    | undefined;

  const spawnSystemctl = (action: "stop" | "start" | "restart") => {
    const child = Bun.spawn(["systemctl", action, options.unit], {
      stdout: "pipe",
      stderr: "pipe",
    });
    return async () => {
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expectSpawnExit({ exitCode, stdout, stderr }, 0, `systemctl ${action}`);
    };
  };

  const armBoth = async () => {
    const direct = await armDirectProbe(options.targets, options.actor);
    try {
      const boxed = await armSandboxProbe(options.targets, options.sandbox);
      return { direct, sandbox: boxed };
    } catch (error) {
      await direct.cancel();
      throw error;
    }
  };

  const cancelPending = async () => {
    if (pendingArmed === undefined) return;
    const current = pendingArmed;
    pendingArmed = undefined;
    await Promise.allSettled([
      current.direct.cancel(),
      current.sandbox.cancel(),
    ]);
  };

  return {
    stopHub: async () => {
      await spawnSystemctl("stop")();
    },
    startHub: async (onTransition: TransitionCheckpoint) => {
      pendingArmed = await armBoth();
      try {
        await spawnSystemctl("start")();
        await onTransition("starting");
      } finally {
        await cancelPending();
      }
    },
    restartHub: async (onTransition: TransitionCheckpoint) => {
      pendingArmed = await armBoth();
      try {
        const restartDone = spawnSystemctl("restart")();
        const restartFailed = restartDone.then(
          () => new Promise<never>(() => undefined),
        );
        // Prevent unhandled rejection if onTransition throws first; restartDone
        // is awaited below when restart fails during waitUntilNotReady.
        restartFailed.catch(() => undefined);
        await waitUntilNotReady(options.feedSocket, waitMs, restartFailed);
        await onTransition("restarting");
        await restartDone;
      } finally {
        await cancelPending();
      }
    },
    probe: async (phase: string) => {
      if (pendingArmed !== undefined) {
        const armed = pendingArmed;
        pendingArmed = undefined;
        await Promise.all([
          armed.direct.release(`systemd-${phase}`),
          armed.sandbox.release(`systemd-${phase}`),
        ]);
        return;
      }
      assertDirectDenied(options.targets, options.actor, `systemd-${phase}`);
      await assertSandboxDenied(
        options.targets,
        options.sandbox,
        `systemd-${phase}`,
      );
    },
  };
}
