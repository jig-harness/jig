// Scope: unit tests for exerciseLifecycleIsolation transition coordination and
// service-state recording, the systemd controls' start coordination, and the
// fixture source token.
import { expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubInstallError } from "../hub-install/staging.ts";
import type { AgentSandbox } from "./hub-install-agent-sandbox.ts";
import {
  exerciseLifecycleIsolation,
  type HubServiceState,
  observeHubReadiness,
  startIsolatedHubFront,
  type Systemctl,
  systemdLifecycleControls,
  writeFixtureSourceToken,
} from "./hub-install-lifecycle.ts";

test("exerciseLifecycleIsolation rejects a fast start that finishes before an async probe runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-fast-start-"));
  try {
    chmodSync(dir, 0o700);
    const fx = await startIsolatedHubFront(dir);
    try {
      await expect(
        exerciseLifecycleIsolation({
          feedSocket: fx.paths.feedSocket,
          frontSocket: fx.paths.frontSocket,
          dashboardOrigin: fx.dashboardOrigin,
          login: fx.login,
          stopHub: fx.stopHub,
          // Fast start that ignores coordination and becomes ready immediately.
          startHub: async () => {
            await fx.startHub();
          },
          restartHub: fx.restartHub,
          probe: async (phase) => {
            if (phase.startsWith("starting")) await Bun.sleep(40);
          },
        }),
      ).rejects.toThrow();
    } finally {
      await fx.closeAll();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("exerciseLifecycleIsolation rejects a fast restart that finishes before an async probe runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-fast-restart-"));
  try {
    chmodSync(dir, 0o700);
    const fx = await startIsolatedHubFront(dir);
    try {
      await expect(
        exerciseLifecycleIsolation({
          feedSocket: fx.paths.feedSocket,
          frontSocket: fx.paths.frontSocket,
          dashboardOrigin: fx.dashboardOrigin,
          login: fx.login,
          stopHub: fx.stopHub,
          startHub: fx.startHub,
          // Fast restart that ignores coordination and becomes ready immediately.
          restartHub: async () => {
            await fx.restartHub();
          },
          probe: async (phase) => {
            if (phase.startsWith("restarting")) await Bun.sleep(40);
          },
        }),
      ).rejects.toThrow();
    } finally {
      await fx.closeAll();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("exerciseLifecycleIsolation rejects a fire-and-forget transition checkpoint that finishes after start", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-unawaited-"));
  try {
    chmodSync(dir, 0o700);
    const fx = await startIsolatedHubFront(dir);
    try {
      await expect(
        exerciseLifecycleIsolation({
          feedSocket: fx.paths.feedSocket,
          frontSocket: fx.paths.frontSocket,
          dashboardOrigin: fx.dashboardOrigin,
          login: fx.login,
          stopHub: fx.stopHub,
          // Launches the probe without awaiting it, so the hub becomes ready
          // before the probe completes (the async timing-gap near miss).
          startHub: async (onTransition) => {
            void onTransition("raced");
            await fx.startHub();
          },
          restartHub: fx.restartHub,
          probe: async (phase) => {
            if (phase.startsWith("starting")) await Bun.sleep(40);
          },
        }),
      ).rejects.toThrow();
    } finally {
      await fx.closeAll();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("exerciseLifecycleIsolation rejects a checkpoint invoked after the hub is already ready", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-post-ready-"));
  try {
    chmodSync(dir, 0o700);
    const fx = await startIsolatedHubFront(dir);
    try {
      await expect(
        exerciseLifecycleIsolation({
          feedSocket: fx.paths.feedSocket,
          frontSocket: fx.paths.frontSocket,
          dashboardOrigin: fx.dashboardOrigin,
          login: fx.login,
          stopHub: fx.stopHub,
          startHub: async (onTransition) => {
            await fx.startHub();
            await onTransition("too-late");
          },
          restartHub: fx.restartHub,
          probe: () => undefined,
        }),
      ).rejects.toThrow();
    } finally {
      await fx.closeAll();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("startIsolatedHubFront holds starting and restarting transitions across slow async probes and records actual service state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-coordinated-"));
  try {
    chmodSync(dir, 0o700);
    const fx = await startIsolatedHubFront(dir);
    try {
      const seenInsideProbe: { phase: string; state: HubServiceState }[] = [];
      const report = await exerciseLifecycleIsolation({
        feedSocket: fx.paths.feedSocket,
        frontSocket: fx.paths.frontSocket,
        dashboardOrigin: fx.dashboardOrigin,
        login: fx.login,
        stopHub: fx.stopHub,
        startHub: fx.startHub,
        restartHub: fx.restartHub,
        probe: async (phase) => {
          // Simulate slow subprocess startup (such as bwrap + python3).
          await Bun.sleep(30);
          const state = await observeHubReadiness(fx.paths.feedSocket);
          seenInsideProbe.push({ phase, state });
        },
      });

      expect(report.confirmedTransitions.starting).toBe(1);
      expect(report.confirmedTransitions.restarting).toBe(2);

      const startingObs = report.observations.find(
        (obs) => obs.stage === "starting",
      );
      expect(startingObs).toEqual({
        phase: "starting-not-ready",
        stage: "starting",
        stateBefore: "not-ready",
        stateAfter: "not-ready",
        confirmedInTransition: true,
      });

      const restartingObs = report.observations.filter(
        (obs) => obs.stage === "restarting",
      );
      expect(restartingObs).toEqual([
        {
          phase: "restarting-stopped",
          stage: "restarting",
          stateBefore: "down",
          stateAfter: "down",
          confirmedInTransition: true,
        },
        {
          phase: "restarting-starting",
          stage: "restarting",
          stateBefore: "not-ready",
          stateAfter: "not-ready",
          confirmedInTransition: true,
        },
      ]);

      expect(seenInsideProbe).toEqual([
        { phase: "running", state: "ready" },
        { phase: "stopped", state: "down" },
        { phase: "starting-not-ready", state: "not-ready" },
        { phase: "started", state: "ready" },
        { phase: "restarting-stopped", state: "down" },
        { phase: "restarting-starting", state: "not-ready" },
        { phase: "restarted", state: "ready" },
      ]);
    } finally {
      await fx.closeAll();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Run `use` against a hub and front in a scratch directory. */
async function withIsolatedHub(
  use: (
    fx: Awaited<ReturnType<typeof startIsolatedHubFront>>,
    dir: string,
  ) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-lifecycle-"));
  try {
    chmodSync(dir, 0o700);
    const fx = await startIsolatedHubFront(dir);
    try {
      await use(fx, dir);
    } finally {
      await fx.closeAll();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test.each(["starting", "restarting"] as const)(
  "exerciseLifecycleIsolation reports a breach from an unawaited %s checkpoint beside a confirmed one",
  async (stage) => {
    await withIsolatedHub(async (fx) => {
      const control = stage === "starting" ? "startHub" : "restartHub";
      const failing = exerciseLifecycleIsolation({
        feedSocket: fx.paths.feedSocket,
        frontSocket: fx.paths.frontSocket,
        dashboardOrigin: fx.dashboardOrigin,
        login: fx.login,
        stopHub: fx.stopHub,
        startHub: fx.startHub,
        restartHub: fx.restartHub,
        [control]: (onTransition: (subphase?: string) => Promise<void>) =>
          fx[control](async (subphase) => {
            void onTransition("unawaited");
            await onTransition(subphase);
          }),
        probe: async (phase) => {
          if (phase === `${stage}-unawaited`)
            throw new HubInstallError("a secret was read");
        },
      });
      await expect(failing).rejects.toThrow("a secret was read");
    });
  },
);

/** A sandbox that runs its programs unconfined: the probes below look for
 * paths that are absent everywhere. */
function unconfinedSandbox(): AgentSandbox {
  const unused = () => {
    throw new HubInstallError("Not used by the start coordination test");
  };
  return {
    run: async (program, args) => {
      const child = Bun.spawn([program, ...args], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        child.exited,
      ]);
      return { exitCode, stdout, stderr: "jig: isolation verified: test\n" };
    },
    spawn: (program, args) => {
      const child = Bun.spawn(
        [
          "/bin/sh",
          "-c",
          'echo "jig: isolation verified: test" >&2; exec "$@"',
          "sh",
          program,
          ...args,
        ],
        { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
      );
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        stderr: child.stderr,
        exited: child.exited,
        kill: () => child.kill(),
      };
    },
    runShowing: unused,
    sources: ["/usr"],
    stop: () => Promise.resolve(),
  };
}

/** systemd controls over `systemctl`, with probes of paths that are absent. */
function controlsOver(systemctl: Systemctl, feedSocket: string, dir: string) {
  const absent = join(dir, "absent");
  return systemdLifecycleControls({
    unit: "jig-hub.service",
    feedSocket,
    targets: {
      secrets: [join(absent, "signing.key")],
      feedSocket: join(absent, "feed.sock"),
      frontSocket: join(absent, "front.sock"),
    },
    actor: {
      kind: "uid",
      uid: process.getuid?.() ?? 0,
      gid: process.getgid?.() ?? 0,
    },
    sandbox: unconfinedSandbox(),
    waitMs: 10_000,
    systemctl,
  });
}

test("systemdLifecycleControls probes a starting hub that is ready before systemctl returns", async () => {
  await withIsolatedHub(async (fx, dir) => {
    const probed = {
      start: Promise.withResolvers<void>(),
      restart: Promise.withResolvers<void>(),
    };
    let active = true;
    let asked = false;
    let activeWhenProbed: boolean | undefined;
    const systemctl: Systemctl = async ([action]) => {
      if (action === "show") {
        asked = true;
        return active ? "active\n" : "inactive\n";
      }
      if (action === "stop") {
        await fx.stopHub();
        active = false;
        return "";
      }
      if (action !== "start" && action !== "restart")
        throw new HubInstallError(`Unexpected systemctl ${action}`);
      if (action === "start") {
        // systemd takes the job up only after the unit was seen inactive.
        const deadline = performance.now() + 1_000;
        while (!asked && performance.now() < deadline) await Bun.sleep(5);
        active = true;
      }
      // The hub starts for as long as the probe needs, up to a deadline, and
      // is ready before the command returns.
      await fx[`${action}Hub`](() =>
        Promise.race([probed[action].promise, Bun.sleep(3_000)]),
      );
      return "";
    };
    const controls = controlsOver(systemctl, fx.paths.feedSocket, dir);
    const report = await exerciseLifecycleIsolation({
      feedSocket: fx.paths.feedSocket,
      frontSocket: fx.paths.frontSocket,
      dashboardOrigin: fx.dashboardOrigin,
      login: fx.login,
      stopHub: controls.stopHub,
      startHub: (onTransition) =>
        controls.startHub(async (subphase) => {
          await onTransition(subphase);
          probed.start.resolve();
        }),
      restartHub: (onTransition) =>
        controls.restartHub(async (subphase) => {
          await onTransition(subphase);
          probed.restart.resolve();
        }),
      probe: async (phase) => {
        if (phase === "starting-starting") activeWhenProbed = active;
        await controls.probe(phase);
      },
    });
    expect(activeWhenProbed).toBe(true);
    expect(report.confirmedTransitions).toEqual({ starting: 1, restarting: 1 });
  });
}, 20_000);

test("systemdLifecycleControls reports a failed systemctl start without waiting for its deadline", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-failed-start-"));
  try {
    const systemctl: Systemctl = async ([action]) => {
      if (action === "show") return "inactive\n";
      throw new HubInstallError("the start job failed");
    };
    const controls = controlsOver(systemctl, join(dir, "feed.sock"), dir);
    let checkpoints = 0;
    await expect(
      controls.startHub(async () => {
        checkpoints++;
      }),
    ).rejects.toThrow("the start job failed");
    expect(checkpoints).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeFixtureSourceToken leaves an installed hub's own token files alone and removes only its fixture", () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-source-token-"));
  try {
    const own = join(dir, "github-token");
    writeFileSync(own, "installed", { mode: 0o600 });
    const owner = {
      uid: process.getuid?.() ?? 0,
      gid: process.getgid?.() ?? 0,
    };
    const first = writeFixtureSourceToken(dir, owner);
    const second = writeFixtureSourceToken(dir, owner);
    expect(new Set([own, first.path, second.path]).size).toBe(3);
    expect(statSync(first.path).mode & 0o777).toBe(0o600);
    expect(readFileSync(own, "utf8")).toBe("installed");
    first.remove();
    second.remove();
    expect(readdirSync(dir)).toEqual(["github-token"]);
    expect(readFileSync(own, "utf8")).toBe("installed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
