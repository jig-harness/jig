// Scope: unit tests for exerciseLifecycleIsolation transition coordination,
// service-state recording, and armed probe synchronization.
import { expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  armDirectProbe,
  exerciseLifecycleIsolation,
  type HubServiceState,
  observeHubReadiness,
  startIsolatedHubFront,
} from "./hub-install-isolation-probe.ts";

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

test("armDirectProbe pauses before access attempts, verifies denial on release, and cleans up on cancel", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-armed-probe-"));
  try {
    const missingDir = join(dir, "absent");
    const targets = {
      secrets: [
        join(missingDir, "signing.key"),
        join(missingDir, "front.secret"),
        join(missingDir, "webhook.secret"),
      ],
      feedSocket: join(missingDir, "feed.sock"),
      frontSocket: join(missingDir, "front.sock"),
    };

    const armed = await armDirectProbe(targets, { kind: "self" });
    await armed.release("missing-dir");

    // Non-vacuity: arm BEFORE creating a readable secret; releasing AFTER
    // creation must observe the new file and fail as a breach, proving no
    // access attempt occurred before release().
    const delayed = await armDirectProbe(targets, { kind: "self" });
    mkdirSync(missingDir, { mode: 0o700 });
    writeFileSync(targets.secrets[0] ?? "", "exposed");
    await expect(delayed.release("post-arm-breach")).rejects.toThrow();

    const canceled = await armDirectProbe(targets, { kind: "self" });
    await canceled.cancel();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
