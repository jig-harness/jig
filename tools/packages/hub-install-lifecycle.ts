// Scope: lifecycle driver for the ADR-0038 single-machine hub boundary proof.
// Runs the isolation probes while a hub is running, stopped, starting and
// restarting, for a hub in this process and for an installed systemd unit.
import { expect } from "bun:test";
import { createPrivateKey, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fchmodSync,
  fchownSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { createFront } from "../../packages/front/src/front.ts";
import { EMPTY_RECOVERY_CHECKPOINT } from "../../packages/hub/src/recovery-log/port.ts";
import {
  startHub,
  type HubOptions,
  type RunningHub,
} from "../../packages/hub/src/server.ts";
import { HUB_SCHEMA_VERSION } from "../../packages/hub/src/storage/version.ts";
import { ensureSecrets } from "../hub-install/files.ts";
import { waitForFront, waitForHubReady } from "../hub-install/hub.ts";
import { DEFAULT_LAYOUT, pathsOf } from "../hub-install/layout.ts";
import { HubInstallError } from "../hub-install/staging.ts";
import type { AgentSandbox } from "./hub-install-agent-sandbox.ts";
import {
  armDirectProbe,
  armSandboxProbe,
  type ArmedProbe,
  assertDirectDenied,
  assertSandboxDenied,
  type IsolationTargets,
  type ProbeActor,
} from "./hub-install-isolation-probe.ts";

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
    const failures: unknown[] = [];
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
      // Reported below, so an attempt nobody awaits is not an unhandled rejection.
      attempt.catch(() => undefined);
      return attempt;
    };
    try {
      await runTransition(checkpoint);
    } catch (error) {
      failures.push(error);
    }
    transitionDone = true;
    // An attempt the transition did not await, or whose error it swallowed,
    // still fails the proof: its rejection can be a detected breach.
    for (const attempt of await Promise.allSettled(pending))
      if (attempt.status === "rejected" && !failures.includes(attempt.reason))
        failures.push(attempt.reason);
    if (failures.length > 1)
      throw new HubInstallError(
        `The ${stage} transition failed: ${failures.map(String).join("\n")}`,
        { cause: failures },
      );
    if (failures.length === 1) throw failures[0];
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
      "X-Forwarded-For": "192.0.2.7",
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
    claimOwnerLive: ({ target }) => !("dutyKind" in target),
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

export interface FixtureSourceToken {
  readonly path: string;
  /** Delete the fixture. */
  remove(): void;
}

/** Write a fixture GitHub source token as a private file of the hub's account,
 * in the directory where an installed hub keeps the real ones. The isolation
 * proof probes it with the hub's own secrets. The home can be an installed
 * hub's, so the file has a name of its own and never replaces another. */
export function writeFixtureSourceToken(
  hubHome: string,
  owner: { readonly uid: number; readonly gid: number },
): FixtureSourceToken {
  const path = join(
    hubHome,
    `github-token.isolation-fixture-${randomBytes(8).toString("hex")}`,
  );
  const fd = openSync(path, "wx", 0o600);
  const remove = () => rmSync(path, { force: true });
  try {
    writeFileSync(fd, "fixture-source-token-not-a-secret\n");
    if (owner.uid !== process.getuid?.() || owner.gid !== process.getgid?.())
      fchownSync(fd, owner.uid, owner.gid);
    fchmodSync(fd, 0o600);
  } catch (error) {
    remove();
    throw error;
  } finally {
    closeSync(fd);
  }
  return { path, remove };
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
      sourceToken.path,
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

/** Runs `systemctl` with these arguments and returns what it printed. */
export type Systemctl = (args: readonly string[]) => Promise<string>;

const runSystemctl: Systemctl = async (args) => {
  const child = Bun.spawn(["systemctl", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expectSpawnExit({ exitCode, stdout, stderr }, 0, `systemctl ${args[0]}`);
  return stdout;
};

/** Wait until systemd has begun to start the stopped unit, so that a probe
 * released next runs while the hub starts and not while it is still stopped.
 * Surfaces an early error from `failed` instead of waiting for the deadline. */
async function waitUntilStarting(
  systemctl: Systemctl,
  unit: string,
  waitMs: number,
  failed: Promise<never>,
): Promise<void> {
  const deadline = performance.now() + waitMs;
  for (;;) {
    const state = await Promise.race([
      systemctl(["show", "--property=ActiveState", "--value", unit]),
      failed,
    ]);
    if (["activating", "active"].includes(state.trim())) return;
    if (performance.now() >= deadline)
      throw new HubInstallError(`${unit} did not begin to start (${waitMs}ms)`);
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
  readonly systemctl?: Systemctl;
}) {
  const waitMs = options.waitMs ?? 30_000;
  const systemctl = options.systemctl ?? runSystemctl;
  let pendingArmed:
    | { readonly direct: ArmedProbe; readonly sandbox: ArmedProbe }
    | undefined;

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

  /** Run `action` and, without waiting for it to finish, the checkpoint once
   * `entered` sees the transition. The unit is `Type=simple`, so the hub can be
   * ready by the time `systemctl` returns. */
  const transition = async (
    action: "start" | "restart",
    entered: (failed: Promise<never>) => Promise<void>,
    checkpoint: () => Promise<void>,
  ): Promise<void> => {
    pendingArmed = await armBoth();
    try {
      const done = systemctl([action, options.unit]);
      const failed = done.then(() => new Promise<never>(() => undefined));
      // `entered` and the last line report a failed command; this only keeps it
      // from being an unhandled rejection when the checkpoint throws first.
      failed.catch(() => undefined);
      await entered(failed);
      await checkpoint();
      await done;
    } finally {
      await cancelPending();
    }
  };

  return {
    stopHub: async () => {
      await systemctl(["stop", options.unit]);
    },
    startHub: (onTransition: TransitionCheckpoint) =>
      transition(
        "start",
        (failed) => waitUntilStarting(systemctl, options.unit, waitMs, failed),
        () => onTransition("starting"),
      ),
    restartHub: (onTransition: TransitionCheckpoint) =>
      transition(
        "restart",
        (failed) => waitUntilNotReady(options.feedSocket, waitMs, failed),
        () => onTransition("restarting"),
      ),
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
