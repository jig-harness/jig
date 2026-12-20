// Scope: end-to-end tests for TrustedLocalSupervisor (binary measurement,
// same-protocol binary substitution rejection, mid-attempt shared-harness
// isolation), fenced planned Hub writer handover vs ordinary 6-minute
// quarantine, dispatcher graceful drain & overlap cutoff, scheduled
// incompatible outages, and disruption probe/canary budget evaluation.
import { chmodSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { digestBytes } from "../../../packages/protocol/src/rolling-upgrade/index.ts";
import { signVerifiedSelection } from "../../../packages/protocol/src/rolling-upgrade/host-messages.ts";
import { DispatcherDrainController } from "../../../packages/dispatcher/src/host/drain.ts";
import {
  measureTrustedBinary,
  TrustedLocalSupervisor,
} from "../../../packages/dispatcher/src/host/supervisor.ts";
import {
  DEFAULT_DISRUPTION_BUDGETS,
  evaluateCanaryObservation,
  evaluateOutageDowntime,
  evaluateProbeSeries,
} from "../../../packages/hub/src/rollout/probes.ts";
import { checkHostRolloutEligibility } from "../../../packages/hub/src/rollout/host-handlers.ts";
import { recoverHubStorage } from "../../../packages/hub/src/storage/index.ts";
import { buildSignedTransition } from "./evidence.ts";
import {
  enrollmentScratch,
  hexDigest,
  makeReleaseFixture,
  openRollingHub,
  rawHex,
  tempWorkDir,
} from "./fixture.ts";

const NOW = 1_800_000_000_000;

describe("TrustedLocalSupervisor binary verification and mid-attempt shared-harness isolation", () => {
  test("rejects substituted same-protocol binary after claim and preserves running attempt across mid-attempt harness switch", () => {
    using tmp = tempWorkDir("jig-supervisor-");
    const f = makeReleaseFixture(NOW);

    const dispA = join(tmp.dir, "dispatcher-a");
    const pubA = join(tmp.dir, "publisher-a");
    const harnA = join(tmp.dir, "harness-a");
    const harnB = join(tmp.dir, "harness-b");
    writeFileSync(dispA, "#!/bin/sh\necho disp-a\n");
    writeFileSync(pubA, "#!/bin/sh\necho pub-a\n");
    writeFileSync(harnA, "#!/bin/sh\necho harness-a\n");
    writeFileSync(harnB, "#!/bin/sh\necho harness-b\n");
    for (const p of [dispA, pubA, harnA, harnB]) chmodSync(p, 0o555);

    const dispDigest = digestBytes(readFileSync(dispA));
    const pubDigest = digestBytes(readFileSync(pubA));
    const harnADigest = digestBytes(readFileSync(harnA));
    const harnBDigest = digestBytes(readFileSync(harnB));

    const selA = signVerifiedSelection(
      {
        instanceId: "hub-rolling-test",
        hostId: "host-1",
        incarnation: "inc-1",
        rolloutGeneration: 1,
        manifestDigest: f.manifestA.manifestDigest,
        dispatcherDigest: dispDigest,
        publisherDigest: pubDigest,
        harnessDigest: harnADigest,
        pluginDigest: f.setA.plugin as string,
        issuedAtMs: NOW,
        expiresAtMs: NOW + 600_000,
      },
      f.hubKeys.privateKey,
    );
    const selB = signVerifiedSelection(
      {
        instanceId: "hub-rolling-test",
        hostId: "host-1",
        incarnation: "inc-1",
        rolloutGeneration: 2,
        manifestDigest: f.manifestB.manifestDigest,
        dispatcherDigest: dispDigest,
        publisherDigest: pubDigest,
        harnessDigest: harnBDigest,
        pluginDigest: f.setA.plugin as string,
        issuedAtMs: NOW + 1_000,
        expiresAtMs: NOW + 600_000,
      },
      f.hubKeys.privateKey,
    );

    const supervisor = new TrustedLocalSupervisor([f.hubRoot]);
    supervisor.setActiveInstallation(selA, {
      dispatcherPath: dispA,
      publisherPath: pubA,
      harnessPath: harnA,
      pluginReceiptDigest: f.setA.plugin as string,
    });

    // 1. Admit attempt 1 on Release A.
    const admitted1 = supervisor.admitForClaim("work-1", 1, NOW);
    expect(admitted1.ok).toBe(true);

    // 2. Shared-harness switches to Release B mid-attempt!
    supervisor.setActiveInstallation(selB, {
      dispatcherPath: dispA,
      publisherPath: pubA,
      harnessPath: harnB,
      pluginReceiptDigest: f.setA.plugin as string,
    });

    // Attempt 1 STILL stays bound to harness A and verifies cleanly!
    const inv1 = supervisor.verifyAtInvocation("work-1", 1, NOW + 2_000);
    expect(inv1.ok).toBe(true);
    if (inv1.ok) {
      expect(inv1.value.binaries.harnessPath).toBe(harnA);
      expect(inv1.value.selection.harnessDigest).toBe(harnADigest);
      expect(
        supervisor.verifyHandshakeReply(
          inv1.value,
          {
            harnessDigest: harnADigest,
            ready: true,
            supportedWorkflows: ["drive-pr"],
          },
          "drive-pr",
        ).ok,
      ).toBe(true);
      // Handshake returning wrong harness digest holds!
      expect(
        supervisor.verifyHandshakeReply(
          inv1.value,
          {
            harnessDigest: harnBDigest,
            ready: true,
            supportedWorkflows: ["drive-pr"],
          },
          "drive-pr",
        ),
      ).toMatchObject({ ok: false, code: "handshake-mismatch" });
    }

    // New attempt 2 picks up harness B!
    const admitted2 = supervisor.admitForClaim("work-2", 1, NOW + 2_000);
    expect(admitted2.ok).toBe(true);
    if (admitted2.ok) {
      expect(admitted2.value.binaries.harnessPath).toBe(harnB);
      expect(admitted2.value.selection.harnessDigest).toBe(harnBDigest);
    }

    // 3. Substitute publisher binary in place after claim (even with same protocol):
    // verifyAtInvocation MUST refuse credentials & selection!
    chmodSync(pubA, 0o755);
    writeFileSync(pubA, "#!/bin/sh\necho rogue-same-protocol-publisher\n");
    chmodSync(pubA, 0o555);
    expect(
      supervisor.verifyAtInvocation("work-2", 1, NOW + 3_000),
    ).toMatchObject({
      ok: false,
      code: "binary-substituted",
    });

    // 4. Expired selection is rejected at invocation; boundAttempt/releaseAttempt track lifecycle.
    expect(supervisor.boundAttempt("work-1", 1)?.binaries.harnessPath).toBe(
      harnA,
    );
    expect(
      supervisor.verifyAtInvocation("work-1", 1, NOW + 601_000),
    ).toMatchObject({ ok: false, code: "selection-expired" });
    supervisor.releaseAttempt("work-1", 1);
    expect(supervisor.boundAttempt("work-1", 1)).toBeUndefined();

    // 5. Direct binary measurement rejects symlinks and group/world-writable files.
    const linkPath = join(tmp.dir, "harness-link");
    symlinkSync(harnA, linkPath);
    expect(measureTrustedBinary(linkPath)).toMatchObject({
      ok: false,
      code: "binary-untrusted",
    });
    const writablePath = join(tmp.dir, "writable-bin");
    writeFileSync(writablePath, "#!/bin/sh\necho writable\n");
    chmodSync(writablePath, 0o777);
    expect(measureTrustedBinary(writablePath)).toMatchObject({
      ok: false,
      code: "binary-untrusted",
    });
  });
});

describe("fenced planned Hub writer handover vs ordinary 6-minute quarantine", () => {
  test("clean planned handover skips 6-minute quarantine; unplanned crash, backup restore, or unproven manifest change enters quarantine or fails closed", async () => {
    using scratch = enrollmentScratch();
    const now = scratch.clock.now();
    const f = makeReleaseFixture(now);

    await using hub = await openRollingHub(scratch, {
      manifestDigest: f.manifestA.manifestDigest,
      hubPackageDigest: f.setA.hub,
      hostPackageDigest: f.setA.dispatcher,
      trustRoots: [f.releaseRoot],
    });
    await hub.rollout.registerManifest({
      signed: f.manifestA.signed,
      actor: "ops",
    });
    await hub.rollout.registerManifest({
      signed: f.manifestB.signed,
      actor: "ops",
    });
    await hub.rollout.registerTransition({
      signed: f.transitionAB.signed,
      actor: "ops",
    });

    // 1. Clean prepared planned handover A -> B skips 6-minute quarantine!
    await hub.rollout.prepareHandover({
      targetManifestDigest: f.manifestB.manifestDigest,
      transitionId: f.transitionAB.signed.transition.transitionId,
      fromStep: "baseline",
      toStep: "replace-writer",
      actor: "ops",
    });
    await hub.restart({
      clean: true,
      manifestDigest: f.manifestB.manifestDigest,
      previousManifestDigest: f.manifestA.manifestDigest,
      hubPackageDigest: f.setB.hub,
      handover: {
        previousCleanStop: true,
        enforceContinuity: true,
      },
    });
    expect(hub.hub.plannedHandoverProven).toBe(true);
    expect(hub.hub.quarantine().active).toBe(false);

    // 2. Unplanned crash (previousCleanStop: false) on same manifest enters 6-minute quarantine!
    await hub.restart({
      clean: false,
      manifestDigest: f.manifestB.manifestDigest,
      hubPackageDigest: f.setB.hub,
      handover: {
        previousCleanStop: false,
        enforceContinuity: true,
      },
    });
    expect(hub.hub.plannedHandoverProven).toBe(false);
    const q = hub.hub.quarantine();
    expect(q.active).toBe(true);
    expect((q.endsAtMs ?? 0) - now).toBeGreaterThanOrEqual(360_000);

    // 3. Unproven manifest switch WITHOUT a matching prepared handover fails closed!
    const backup = join(scratch.directory, "unproven-test.sqlite");
    hub.backupTo(backup);
    const fence = await hub.anchor.readCoordinator("hub-rolling-test");
    expect(fence.ok).toBe(true);
    if (fence.ok) {
      const refused = await recoverHubStorage(
        {
          databasePath: backup,
          instance: {
            instanceId: "hub-rolling-test",
            generation: 1,
            manifestDigest: rawHex(hexDigest("unapproved-manifest-x")),
            previousManifestDigest: rawHex(f.manifestB.manifestDigest),
          },
        },
        {
          log: hub.anchor,
          coordinator: hub.anchor,
          expectedFence: fence.value,
          reason: "reconcile",
          handover: { previousCleanStop: true, enforceContinuity: true },
          now: scratch.clock.now,
        },
      );
      expect(refused).toMatchObject({ ok: false, code: "checkpoint-mismatch" });
    }
  });
});

describe("dispatcher drain, incompatible outage workflow, and disruption probe budgets", () => {
  test("dispatcher drain enforces overlap cutoff, lease-boundary cancel, and blocks completion while outbox/uncertain effects remain", async () => {
    let pendingOutbox = 1;
    let uncertainEffects = 1;
    const cancelled: string[] = [];
    const controller = new DispatcherDrainController({
      pendingCount: () => pendingOutbox,
      uncertainCount: () => uncertainEffects,
      async reconcile() {
        // Reconciler only clears when external evidence settles.
      },
    });

    // Overlap cutoff prevents starting a job that won't finish within remaining overlap.
    controller.setOverlapDeadline(NOW + 60_000);
    expect(controller.canClaimNewWork(30_000, NOW).allowed).toBe(true);
    expect(controller.canClaimNewWork(90_000, NOW).allowed).toBe(false);

    controller.registerAttempt({
      workId: "w-1",
      attempt: 1,
      leaseId: "lease-1",
      harnessExecutable: "/opt/jig/release-a/harness",
      manifestDigest: hexDigest("manifest-a"),
      cancel(reason) {
        cancelled.push(reason);
      },
    });

    // Begin drain: stops new claims immediately, not drained while worker + outbox + uncertain effects exist.
    controller.beginDrain("replace-dispatcher");
    expect(controller.canClaimNewWork(1_000, NOW).allowed).toBe(false);
    expect(controller.status().drained).toBe(false);

    // Lease renewal failure cancels protected work immediately at lease boundary.
    await controller.stopAtLeaseBoundary("lease-1", "revoked-artifact");
    expect(cancelled).toEqual(["revoked-artifact"]);
    controller.completeAttempt("lease-1");

    // Still NOT drained while outbox & uncertain effects remain unsettled!
    expect(controller.status().drained).toBe(false);
    let clockNow = NOW;
    const stillPending = await controller.waitUntilDrained(
      () => {
        clockNow += 25;
        return clockNow;
      },
      NOW + 50,
      1,
    );
    expect(stillPending.drained).toBe(false);
    pendingOutbox = 0;
    expect(controller.status().drained).toBe(false);
    uncertainEffects = 0;
    const finished = await controller.waitUntilDrained(() => NOW, NOW + 50, 1);
    expect(finished.drained).toBe(true);

    // Overlap expiry cancels any remaining active attempt and reconciles outbox.
    const expiredCancelled: string[] = [];
    controller.registerAttempt({
      workId: "w-2",
      attempt: 1,
      leaseId: "lease-2",
      harnessExecutable: "/opt/jig/release-a/harness",
      manifestDigest: hexDigest("manifest-a"),
      cancel(reason) {
        expiredCancelled.push(reason);
      },
    });
    await controller.enforceOverlapExpiry(NOW + 120_000);
    expect(expiredCancelled).toEqual(["overlap-expired"]);
  });

  test("paused-incompatible transition closes admissions under scheduled outage and refuses reopen without verified backup, writer exclusion, and target verification", async () => {
    using scratch = enrollmentScratch();
    const now = scratch.clock.now();
    const f = makeReleaseFixture(now);

    await using hub = await openRollingHub(scratch, {
      manifestDigest: f.manifestA.manifestDigest,
      hubPackageDigest: f.setA.hub,
      hostPackageDigest: f.setA.dispatcher,
      trustRoots: [f.releaseRoot],
    });
    await hub.rollout.registerManifest({
      signed: f.manifestA.signed,
      actor: "ops",
    });
    await hub.rollout.registerManifest({
      signed: f.manifestB.signed,
      actor: "ops",
    });
    const incompatible = buildSignedTransition({
      transitionId: "tr-breaking-1",
      sequence: 2,
      kind: "paused-incompatible",
      sourceManifestDigest: f.manifestA.manifestDigest,
      targetManifestDigest: f.manifestB.manifestDigest,
      source: f.setA,
      target: f.setB,
      viewerExchangeVersions: [2],
      viewerOperationVersions: { "viewer.hello": 1 },
      hostExchangeVersions: [2],
      allowedSchemaVersions: [9],
      platforms: ["linux-x64"],
      engines: ["sqlite"],
      issuedAtMs: now,
      expiresAtMs: now + 3_600_000,
      signingKey: f.releaseKeys.privateKey,
    });
    await hub.rollout.registerTransition({
      signed: incompatible.signed,
      actor: "ops",
    });

    await hub.rollout.scheduleOutage({
      transitionId: "tr-breaking-1",
      scopes: ["sample/widgets"],
      windowStartMs: now,
      windowEndMs: now + 1_800_000,
      backupDigest: hexDigest("pre-outage-backup"),
      actor: "ops",
    });

    // Admissions closed during scheduled outage!
    expect(checkHostRolloutEligibility(hub.hub, "any-host", now)).toMatchObject(
      {
        ok: false,
        code: "work-stopped",
      },
    );

    // Reopen refused without verified writer exclusion & target verification!
    await expect(
      hub.rollout.reopenOutage({
        backupDigest: hexDigest("pre-outage-backup"),
        excludedWritersVerified: false,
        targetVerified: true,
        actor: "ops",
      }),
    ).rejects.toMatchObject({ failure: { code: "authority-unverified" } });

    // Reopen succeeds once backup, excluded writers, and target are all verified!
    await hub.rollout.reopenOutage({
      backupDigest: hexDigest("pre-outage-backup"),
      excludedWritersVerified: true,
      targetVerified: true,
      actor: "ops",
    });
    expect(hub.hub.rolloutState().state).toBe("idle");
  });

  test("disruption probe evaluator enforces bracketed last-success-to-first-recovery budgets, canary gate, and separate single-host vs outage reporting", () => {
    // 1. Passing 1-second probe series: 6s read disruption (<= 10s budget), bracketed!
    const passingReads = evaluateProbeSeries(
      [
        { kind: "read", atMs: NOW + 0, ok: true },
        { kind: "read", atMs: NOW + 1_000, ok: false, detail: "handover" },
        { kind: "read", atMs: NOW + 5_000, ok: false, detail: "handover" },
        { kind: "read", atMs: NOW + 6_000, ok: true },
      ],
      "read",
      DEFAULT_DISRUPTION_BUDGETS.maxConsecutiveFailedReadsMs,
    );
    expect(passingReads).toMatchObject({
      passed: true,
      bracketed: true,
      maxOutageMs: 6_000,
      budgetMs: 10_000,
    });

    // 2. Missing trailing recovery bracket fails with bracketed=false and failure summary!
    const unbracketed = evaluateProbeSeries(
      [
        { kind: "eligible-start", atMs: NOW + 0, ok: true },
        {
          kind: "eligible-start",
          atMs: NOW + 1_000,
          ok: false,
          detail: "still-down",
        },
      ],
      "eligible-start",
      DEFAULT_DISRUPTION_BUDGETS.maxBlockedStartsMs,
    );
    expect(unbracketed).toMatchObject({
      passed: false,
      bracketed: false,
    });
    expect(unbracketed.failure?.reason).toContain("Unbracketed");

    // 3. Exceeding 10s read budget fails with bracketed=true and FailedProbeSummary!
    const breached = evaluateProbeSeries(
      [
        { kind: "read", atMs: NOW + 0, ok: true },
        { kind: "read", atMs: NOW + 1_000, ok: false, detail: "stalled" },
        { kind: "read", atMs: NOW + 12_000, ok: true },
      ],
      "read",
      DEFAULT_DISRUPTION_BUDGETS.maxConsecutiveFailedReadsMs,
    );
    expect(breached).toMatchObject({
      passed: false,
      bracketed: true,
      maxOutageMs: 12_000,
    });
    expect(breached.failure?.probeKind).toBe("read");

    // 4. Canary observation requires >= 15 min AND >= 1 completed real job with 0 unexpected errors!
    expect(
      evaluateCanaryObservation({
        hostId: "host-canary-1",
        upgradedAtMs: NOW,
        observedUntilMs: NOW + 10 * 60_000,
        completedAuthorizedJobs: 1,
        unplannedErrors: 0,
      }).passed,
    ).toBe(false);
    expect(
      evaluateCanaryObservation({
        hostId: "host-canary-1",
        upgradedAtMs: NOW,
        observedUntilMs: NOW + 15 * 60_000,
        completedAuthorizedJobs: 0,
        unplannedErrors: 0,
      }).passed,
    ).toBe(false);
    expect(
      evaluateCanaryObservation({
        hostId: "host-canary-1",
        upgradedAtMs: NOW,
        observedUntilMs: NOW + 15 * 60_000,
        completedAuthorizedJobs: 1,
        unplannedErrors: 0,
      }).passed,
    ).toBe(true);

    // 5. Single-host replacement and incompatible outage are reported separately!
    const singleHostReport = evaluateOutageDowntime({
      category: "single-host-pause",
      closedAtMs: NOW + 1_000,
      reopenedAtMs: NOW + 46_000,
      approvedWindowStartMs: NOW,
      approvedWindowEndMs: NOW + 300_000,
    });
    expect(singleHostReport.category).toBe("single-host-pause");
    expect(singleHostReport.measuredDowntimeMs).toBe(45_000);
    expect(singleHostReport.withinApprovedWindow).toBe(true);

    const incompatibleReport = evaluateOutageDowntime({
      category: "incompatible-outage",
      closedAtMs: NOW + 1_000,
      reopenedAtMs: NOW + 1_201_000,
      approvedWindowStartMs: NOW,
      approvedWindowEndMs: NOW + 1_800_000,
    });
    expect(incompatibleReport.category).toBe("incompatible-outage");
    expect(incompatibleReport.measuredDowntimeMs).toBe(1_200_000);
    expect(incompatibleReport.withinApprovedWindow).toBe(true);
  });
});
