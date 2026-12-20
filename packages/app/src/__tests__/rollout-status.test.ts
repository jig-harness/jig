import { expect, test } from "bun:test";
import type { RedactedRolloutStatus } from "@jig/protocol/rolling-upgrade-viewer";
import { LiveViewer } from "../live-viewer.ts";
import { heartbeat, hello, NOW, snapshot } from "./fixtures.ts";
import { until as domUntil, useDocument } from "./dom.ts";
import { mine, setup } from "./health-case.ts";
import {
  fixture,
  pending,
  respond,
  until as viewerUntil,
} from "./live-viewer-fixture.ts";

useDocument();

const sampleRollout: RedactedRolloutStatus = {
  rolloutGeneration: 4,
  state: "active",
  activeTransitionId: "tr-a-to-b",
  currentStep: "replace-front",
  targetStep: "serve-app",
  currentManifestDigest: `sha256:${"a".repeat(64)}`,
  targetManifestDigest: `sha256:${"b".repeat(64)}`,
  remainingOverlapMs: 300_000,
  approval: {
    status: "operator-approved",
    preauthorized: false,
    approvedBy: "ops-alice",
    approvedAtMs: NOW - 60_000,
    expiresAtMs: NOW + 3_600_000,
    maxUnavailableHosts: 1,
  },
  drainingJobs: 2,
  unavailableCapacity: 1,
  visibleInstallations: 2,
  upgradedInstallations: 1,
  safeNextAction: "Wait for draining jobs to finish before switching host-2.",
  owner: "ops-alice",
  supportedViewerExchangeVersions: [1, 2],
  withdrawnViewerExchangeVersions: [],
  installations: [
    {
      installationId: mine.hostId,
      label: "My laptop",
      role: "dispatcher",
      platform: "darwin-arm64",
      status: "draining",
      currentDigests: {
        dispatcher: `sha256:${"1".repeat(64)}`,
        harness: `sha256:${"2".repeat(64)}`,
      },
      targetDigests: {
        dispatcher: `sha256:${"3".repeat(64)}`,
        harness: `sha256:${"4".repeat(64)}`,
      },
      drainingJobs: 2,
      outstandingJobs: 2,
      revocationFresh: true,
      packageSetStatus: "mixed-allowed",
      currentStep: "replace-front",
      lastContactAtMs: NOW - 30_000,
      updateAgeMs: 120_000,
      absentOptionalComponents: ["front", "integration"],
      safeNextAction: "Wait for 2 draining jobs to finish.",
    },
  ],
};

test("Fleet Health renders redacted rollout status and passes host filter through", async () => {
  const requested: (string | undefined)[] = [];
  const view = setup({
    fleetScope: "owned",
    health: { hosts: [mine] },
    rollout: (installationId) => {
      requested.push(installationId);
      return sampleRollout;
    },
  });
  try {
    await view.settled();
    await domUntil(() => view.text().includes("Package rollout"));
    expect(requested).toEqual([undefined]);
    const section =
      view.fleet.root.querySelector<HTMLElement>(".rollout-section");
    expect(section?.hidden).toBe(false);
    expect(view.text()).toContain("Gen 4");
    expect(view.text()).toContain("tr-a-to-b (replace-front → serve-app)");
    expect(view.text()).toContain("by ops-alice");
    expect(view.text()).toContain("Supported: 1, 2");
    expect(view.text()).toContain("front, integration");
    expect(view.text()).toContain(
      "Wait for draining jobs to finish before switching host-2.",
    );

    // Focusing a single host forwards installationId to the Hub.
    view.change({}, undefined, mine.hostId);
    await domUntil(() => requested.length >= 2);
    expect(requested[1]).toBe(mine.hostId);
  } finally {
    view.fleet.dispose();
  }
});

test("Fleet Health shows failed probe and pause reason when a rollout halts", async () => {
  const halted: RedactedRolloutStatus = {
    ...sampleRollout,
    state: "halted",
    pauseReason: "Disruption probe breached failed-read budget.",
    failedProbe: {
      probeKind: "read",
      observedAtMs: NOW - 5_000,
      measuredDurationMs: 12_500,
      budgetMs: 10_000,
      bracketed: true,
      reason: "Read disruption lasted 12.5s (> 10s budget).",
    },
  };
  const view = setup({
    fleetScope: "all",
    health: { hosts: [mine] },
    rollout: () => halted,
  });
  try {
    await view.settled();
    await domUntil(() => view.text().includes("Failed read probe"));
    expect(view.text()).toContain(
      "Paused: Disruption probe breached failed-read budget.",
    );
    expect(view.text()).toContain("bracketed");
    expect(view.text()).toContain("Read disruption lasted 12.5s");
  } finally {
    view.fleet.dispose();
  }
});

test("LiveViewer clears cached view and cursors on withdrawn viewer exchange version (426)", async () => {
  let withdraw = false;
  const seenCursors: string[] = [];
  const viewer = new LiveViewer(
    fixture((message, signal) => {
      if (message.kind === "viewer.hello") {
        if (withdraw) {
          return respond(
            message,
            "error",
            {
              code: "version-incompatible",
              reason:
                "Viewer exchange version 1 was withdrawn; reload the app.",
            },
            426,
          );
        }
        return respond(message, "viewer.hello", hello);
      }
      if (message.kind === "viewer.snapshot") {
        return respond(message, "viewer.snapshot", snapshot);
      }
      if (message.kind !== "viewer.changes") throw new Error("Unexpected read");
      seenCursors.push(message.payload.cursor);
      if (!message.payload.waitMs) {
        return respond(message, "viewer.batch", heartbeat);
      }
      if (!withdraw) {
        withdraw = true;
        return respond(
          message,
          "error",
          {
            code: "version-incompatible",
            reason: "Viewer exchange version 1 was withdrawn.",
          },
          426,
        );
      }
      return pending(signal);
    }),
  );
  try {
    viewer.setActive(true);
    const unavailable = await viewerUntil(
      viewer,
      (state) => state.phase === "unavailable",
    );
    expect(unavailable.view).toBeUndefined();
    expect(unavailable.authority).toBeUndefined();
    expect(unavailable.current).toBe(false);
    expect(unavailable.problem).toContain("Reload the page");
    expect(unavailable.problem).toContain("(version-incompatible)");
    // Stale cursor was never reused after withdrawal.
    expect(seenCursors).toEqual([snapshot.cursor, snapshot.cursor]);
  } finally {
    viewer.dispose();
  }
});
