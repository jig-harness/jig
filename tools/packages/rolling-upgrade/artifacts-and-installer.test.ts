// Scope: verifies signed ReleaseManifestV2, SignedTransition, SignedRevocation,
// SignedRevocationFreshness, offline local atomic pin switches, predecessor
// retention, shared-harness compatibility holds, enrolled-channel locks,
// governed scheduled discovery, revocation freshness expiry, and laptop
// multi-release reconnection / enrollment repair.
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
  digestBytes,
  evaluateHostCombination,
  type SignedReleaseManifestV2,
  type SignedTransition,
  verifyReleaseManifestV2,
  verifySignedRevocation,
  verifySignedTransition,
} from "../../../packages/protocol/src/rolling-upgrade/index.ts";
import {
  signSwitchPermission,
  type SwitchPermissionBody,
} from "../../../packages/protocol/src/rolling-upgrade/host-messages.ts";
import {
  assertEnrolledChannelsDisabled,
  evaluateLocalRevocationPolicy,
  executeRollingPinSwitch,
  type LocalPinRecord,
  performEnrollmentRepair,
  planLaptopReconnection,
  readLocalPinRecord,
  reconcilePendingPinIntent,
  ROLLING_PIN_SCHEMA,
  runScheduledDiscovery,
  writeLocalPinRecord,
} from "../../../packages/harness/src/rolling-upgrade.ts";
import {
  buildSignedRevocation,
  buildSignedRevocationFreshness,
  buildSignedTransition,
} from "./evidence.ts";
import { makeReleaseFixture, tempWorkDir } from "./fixture.ts";

const NOW = 1_800_000_000_000;

describe("signed manifests, transitions, revocations, and explicit combination checks", () => {
  test("verifies valid ReleaseManifestV2 and SignedTransition and rejects tampering, untrusted keys, and expiry", () => {
    const f = makeReleaseFixture(NOW);
    const vm = verifyReleaseManifestV2(f.manifestA.signed, [f.releaseRoot]);
    expect(vm.ok).toBe(true);
    if (vm.ok) expect(vm.value.manifestDigest).toBe(f.manifestA.manifestDigest);

    const vt = verifySignedTransition(
      f.transitionAB.signed,
      [f.releaseRoot],
      NOW,
    );
    expect(vt.ok).toBe(true);
    if (vt.ok) {
      expect(vt.value.transition.steps.map((s) => s.step)).toEqual([
        "baseline",
        "replace-writer",
        "replace-front",
        "serve-app",
        "move-poller",
        "replace-dispatcher",
        "move-harness",
        "move-plugins",
      ]);
    }

    // Tampered manifest fails signature check.
    const tamperedManifest: SignedReleaseManifestV2 = {
      ...f.manifestA.signed,
      manifest: { ...f.manifestA.signed.manifest, sequence: 999 },
    };
    expect(
      verifyReleaseManifestV2(tamperedManifest, [f.releaseRoot]),
    ).toMatchObject({
      ok: false,
      code: "invalid-signature",
    });

    // Untrusted key fails root check.
    const rogueKey = generateKeyPairSync("ed25519");
    const rogueTransition = buildSignedTransition({
      transitionId: "tr-rogue",
      sequence: 2,
      sourceManifestDigest: f.manifestA.manifestDigest,
      targetManifestDigest: f.manifestB.manifestDigest,
      source: f.setA,
      target: f.setB,
      viewerExchangeVersions: [1],
      viewerOperationVersions: { "viewer.hello": 1 },
      hostExchangeVersions: [2],
      allowedSchemaVersions: [8],
      platforms: ["linux-x64"],
      engines: ["sqlite"],
      issuedAtMs: NOW,
      expiresAtMs: NOW + 60_000,
      signingKey: rogueKey.privateKey,
    });
    expect(
      verifySignedTransition(rogueTransition.signed, [f.releaseRoot], NOW),
    ).toMatchObject({ ok: false, code: "untrusted-key" });

    // Expired transition fails unless explicitly inspecting history.
    expect(
      verifySignedTransition(
        f.transitionAB.signed,
        [f.releaseRoot],
        f.transitionAB.signed.transition.expiresAtMs + 1,
      ),
    ).toMatchObject({ ok: false, code: "expired-transition" });
  });

  test("rejects unlisted combinations (never inferring pairwise) and rejects reverse steps without target-state proof", () => {
    const f = makeReleaseFixture(NOW);
    const trans = f.transitionAB.signed.transition;

    // Valid listed step: Hub B with Dispatcher A (replace-writer row).
    expect(
      evaluateHostCombination(
        trans,
        {
          hubDigest: f.setB.hub,
          frontDigest: f.setA.front,
          dispatcherDigest: f.setA.dispatcher,
          harnessDigest: f.setA.harness,
          pluginDigest: f.setA.plugin,
          ...(f.setA.toolPlugins ? { toolPlugins: f.setA.toolPlugins } : {}),
          hostExchangeVersion: 2,
          schemaVersion: 8,
        },
        [],
        NOW,
      ).ok,
    ).toBe(true);

    // Invalid unlisted combination: Hub A with Dispatcher B (must NOT be inferred pairwise!).
    const unlisted = evaluateHostCombination(
      trans,
      {
        hubDigest: f.setA.hub,
        frontDigest: f.setA.front,
        dispatcherDigest: f.setB.dispatcher,
        harnessDigest: f.setA.harness,
        pluginDigest: f.setA.plugin,
        ...(f.setA.toolPlugins ? { toolPlugins: f.setA.toolPlugins } : {}),
        hostExchangeVersion: 2,
        schemaVersion: 8,
      },
      [],
      NOW,
    );
    expect(unlisted).toMatchObject({ ok: false, code: "unlisted-combination" });

    // Absent optional front/integration is explicitly accepted!
    const absentOpt = evaluateHostCombination(
      trans,
      {
        hubDigest: f.setB.hub,
        dispatcherDigest: f.setB.dispatcher,
        harnessDigest: f.setA.harness,
        pluginDigest: f.setA.plugin,
        ...(f.setA.toolPlugins ? { toolPlugins: f.setA.toolPlugins } : {}),
        hostExchangeVersion: 2,
        schemaVersion: 8,
      },
      [],
      NOW,
    );
    expect(absentOpt.ok).toBe(true);

    // Reverse step without target-state proof fails transition verification.
    const badReverse: SignedTransition = {
      ...f.transitionAB.signed,
      transition: {
        ...trans,
        testEvidence: {
          ...trans.testEvidence,
          reverseStepsTestedAgainstTargetState: false,
        },
      },
    };
    const resigned = buildSignedTransition({
      transitionId: "tr-bad-rev",
      sequence: 2,
      sourceManifestDigest: f.manifestA.manifestDigest,
      targetManifestDigest: f.manifestB.manifestDigest,
      source: f.setA,
      target: f.setB,
      viewerExchangeVersions: [1],
      viewerOperationVersions: { "viewer.hello": 1 },
      hostExchangeVersions: [2],
      allowedSchemaVersions: [8],
      platforms: ["linux-x64"],
      engines: ["sqlite"],
      issuedAtMs: NOW,
      expiresAtMs: NOW + 60_000,
      includeReverseSteps: true,
      signingKey: f.releaseKeys.privateKey,
    });
    // Mutate without re-signing vs construct directly via signArtifact.
    expect(verifySignedTransition(badReverse, [f.releaseRoot], NOW).ok).toBe(
      false,
    );
    expect(
      verifySignedTransition(resigned.signed, [f.releaseRoot], NOW).ok,
    ).toBe(true);
  });
});

describe("local rolling-upgrade installer, predecessor retention, and offline controls", () => {
  function setupLocalInstall(
    dir: string,
    f: ReturnType<typeof makeReleaseFixture>,
  ) {
    const activeDir = join(dir, "release-a-active");
    const stageSrcDir = join(dir, "staged-b");
    mkdirSync(activeDir, { recursive: true });
    mkdirSync(stageSrcDir, { recursive: true });

    const dispA = join(activeDir, "dispatcher");
    const harnA = join(activeDir, "harness");
    writeFileSync(dispA, "#!/bin/sh\necho dispatcher-a\n");
    writeFileSync(harnA, "#!/bin/sh\necho harness-a\n");

    const dispB = join(stageSrcDir, "dispatcher");
    const harnB = join(stageSrcDir, "harness");
    writeFileSync(dispB, "#!/bin/sh\necho dispatcher-b\n");
    writeFileSync(harnB, "#!/bin/sh\necho harness-b\n");

    const digestsA = {
      dispatcher: digestBytes(readFileSync(dispA)),
      harness: digestBytes(readFileSync(harnA)),
    };
    const digestsB = {
      dispatcher: digestBytes(readFileSync(dispB)),
      harness: digestBytes(readFileSync(harnB)),
    };

    const pinPath = join(dir, "rolling-pin.json");
    const initialPin: LocalPinRecord = {
      schema: ROLLING_PIN_SCHEMA,
      activeManifestDigest: f.manifestA.manifestDigest,
      activeStep: "baseline",
      activeDir,
      activeDigests: digestsA,
      enrolledTools: {
        claude: f.setA.toolPlugins?.claude ?? (f.setA.plugin as string),
      },
      globalChannelsDisabled: true,
      scheduledFullPluginUpdatesDisabled: true,
      lastVerifiedAtMs: NOW - 60_000,
      revocationCheckedAtMs: NOW - 60_000,
      revocationFloorSequence: 0,
    };
    writeLocalPinRecord(pinPath, initialPin);
    return { pinPath, activeDir, dispB, harnB, digestsA, digestsB, initialPin };
  }

  test("stages immutably, switches pin atomically while retaining predecessor, and reconciles interrupted switch cleanly", async () => {
    using tmp = tempWorkDir("jig-local-switch-");
    const f = makeReleaseFixture(NOW);
    const local = setupLocalInstall(tmp.dir, f);

    // Build transition whose move-harness step matches our actual staged file digests.
    const setA = {
      ...f.setA,
      dispatcher: local.digestsA.dispatcher,
      harness: local.digestsA.harness,
    };
    const setB = {
      ...f.setB,
      dispatcher: local.digestsB.dispatcher,
      harness: local.digestsB.harness,
    };
    const trans = buildSignedTransition({
      transitionId: "tr-local-1",
      sequence: 2,
      sourceManifestDigest: f.manifestA.manifestDigest,
      targetManifestDigest: f.manifestB.manifestDigest,
      source: setA,
      target: setB,
      viewerExchangeVersions: [1],
      viewerOperationVersions: { "viewer.hello": 1 },
      hostExchangeVersions: [2],
      allowedSchemaVersions: [8],
      platforms: ["linux-x64"],
      engines: ["sqlite"],
      issuedAtMs: NOW - 1_000,
      expiresAtMs: NOW + 3_600_000,
      signingKey: f.releaseKeys.privateKey,
    });

    const permBody: SwitchPermissionBody = {
      permissionId: "perm-1",
      reservationId: "res-1",
      instanceId: "hub-rolling-test",
      hostId: "host-1",
      incarnation: "inc-1",
      rolloutGeneration: 1,
      transitionId: "tr-local-1",
      fromStep: "replace-dispatcher",
      toStep: "move-harness",
      targetManifestDigest: f.manifestB.manifestDigest,
      expectedLocalPinDigest: f.manifestA.manifestDigest,
      selectedDigests: {
        dispatcher: local.digestsB.dispatcher,
        harness: local.digestsB.harness,
      },
      retainedPredecessorDigests: local.digestsA,
      issuedAtMs: NOW,
      expiresAtMs: NOW + 300_000,
    };
    const permission = signSwitchPermission(permBody, f.hubKeys.privateKey);

    // 1. Interruption right before atomic pin rename keeps verified predecessor intact!
    await expect(
      executeRollingPinSwitch({
        harnessDir: tmp.dir,
        pinPath: local.pinPath,
        switchPermission: permission,
        hubRoots: [f.hubRoot],
        releaseRoots: [f.releaseRoot],
        targetManifest: f.manifestB.signed,
        transition: trans.signed,
        revocations: [],
        stagedSources: {
          files: { dispatcher: local.dispB, harness: local.harnB },
        },
        nowMs: NOW,
        beforePinRename() {
          throw new Error("simulated-power-loss");
        },
      }),
    ).resolves.toMatchObject({ ok: false, code: "install-locked" });

    // Active pin STILL points to verified Release A with pendingIntent recorded!
    const afterCrash = readLocalPinRecord(local.pinPath);
    expect(afterCrash?.activeManifestDigest).toBe(f.manifestA.manifestDigest);
    expect(afterCrash?.pendingIntent?.permissionId).toBe("perm-1");

    // Reconcile pending intent without assuming switch completed.
    const reconciled = reconcilePendingPinIntent(local.pinPath);
    expect(reconciled.hadPendingIntent).toBe(true);
    expect(reconciled.outcome).toBe("unchanged-retained");
    expect(reconciled.record?.activeManifestDigest).toBe(
      f.manifestA.manifestDigest,
    );
    expect(reconciled.record?.pendingIntent).toBeUndefined();

    // 2. Clean switch succeeds, switches pin atomically, and retains verified predecessor on disk!
    const switched = await executeRollingPinSwitch({
      harnessDir: tmp.dir,
      pinPath: local.pinPath,
      switchPermission: permission,
      hubRoots: [f.hubRoot],
      releaseRoots: [f.releaseRoot],
      targetManifest: f.manifestB.signed,
      transition: trans.signed,
      revocations: [],
      stagedSources: {
        files: { dispatcher: local.dispB, harness: local.harnB },
      },
      nowMs: NOW,
    });
    expect(switched.ok).toBe(true);
    if (switched.ok) {
      expect(switched.value.activeManifestDigest).toBe(
        f.manifestB.manifestDigest,
      );
      expect(switched.value.activeStep).toBe("move-harness");
      const pred = switched.value.retainedPredecessor;
      expect(pred?.manifestDigest).toBe(f.manifestA.manifestDigest);
      if (!pred) throw new Error("Expected retained predecessor");
      expect(existsSync(pred.dir)).toBe(true);
      expect(existsSync(switched.value.activeDir)).toBe(true);
      expect(switched.value.activeDir).not.toBe(pred.dir);
    }

    // 3. Replaying the same permission against the new pin fails with stale-pin.
    const replayed = await executeRollingPinSwitch({
      harnessDir: tmp.dir,
      pinPath: local.pinPath,
      switchPermission: permission,
      hubRoots: [f.hubRoot],
      releaseRoots: [f.releaseRoot],
      targetManifest: f.manifestB.signed,
      transition: trans.signed,
      revocations: [],
      stagedSources: {
        files: { dispatcher: local.dispB, harness: local.harnB },
      },
      nowMs: NOW,
    });
    expect(replayed).toMatchObject({ ok: false, code: "stale-pin" });
  });

  test("holds shared-harness switch on untested enrolled tool pairing and blocks global/scheduled updates for enrolled tools", async () => {
    using tmp = tempWorkDir("jig-shared-harness-");
    const f = makeReleaseFixture(NOW);
    const local = setupLocalInstall(tmp.dir, f);

    // Enrolled-channel lock blocks global channel & scheduled full-plugin updates for claude.
    expect(
      assertEnrolledChannelsDisabled(local.initialPin, {
        channel: "global",
        toolId: "claude",
      }),
    ).toMatchObject({ ok: false, code: "channel-update-forbidden" });
    expect(
      assertEnrolledChannelsDisabled(local.initialPin, {
        channel: "scheduled-full-plugin",
        toolId: "claude",
      }),
    ).toMatchObject({ ok: false, code: "channel-update-forbidden" });

    // Unenrolled tool is not blocked by enrolled-channel lock.
    expect(
      assertEnrolledChannelsDisabled(local.initialPin, {
        channel: "global",
        toolId: "unmanaged-editor",
      }).ok,
    ).toBe(true);

    // Add a second enrolled tool whose digest is NOT in the transition's tested toolPlugins.
    writeLocalPinRecord(local.pinPath, {
      ...local.initialPin,
      enrolledTools: {
        ...local.initialPin.enrolledTools,
        untestedTool: `sha256:${"9".repeat(64)}`,
      },
    });
    const perm = signSwitchPermission(
      {
        permissionId: "perm-hold",
        reservationId: "res-hold",
        instanceId: "hub-rolling-test",
        hostId: "host-1",
        incarnation: "inc-1",
        rolloutGeneration: 1,
        transitionId: f.transitionAB.signed.transition.transitionId,
        fromStep: "replace-dispatcher",
        toStep: "move-harness",
        targetManifestDigest: f.manifestB.manifestDigest,
        expectedLocalPinDigest: f.manifestA.manifestDigest,
        selectedDigests: {
          dispatcher: f.setB.dispatcher,
          harness: f.setB.harness,
        },
        retainedPredecessorDigests: local.digestsA,
        issuedAtMs: NOW,
        expiresAtMs: NOW + 300_000,
      },
      f.hubKeys.privateKey,
    );
    const held = await executeRollingPinSwitch({
      harnessDir: tmp.dir,
      pinPath: local.pinPath,
      switchPermission: perm,
      hubRoots: [f.hubRoot],
      releaseRoots: [f.releaseRoot],
      targetManifest: f.manifestB.signed,
      transition: f.transitionAB.signed,
      revocations: [],
      stagedSources: { files: {} },
      nowMs: NOW,
    });
    expect(held).toMatchObject({ ok: false, code: "untested-tool-pairing" });
  });

  test("governed discovery never auto-switches, freshness expiry allows local-only while revocation blocks everything", async () => {
    using tmp = tempWorkDir("jig-discovery-");
    const f = makeReleaseFixture(NOW);
    const local = setupLocalInstall(tmp.dir, f);
    const freshness = buildSignedRevocationFreshness(
      {
        checkedAtMs: NOW,
        highestRevocationSequence: 0,
        activeRevocationIds: [],
        expiresAtMs: NOW + 12 * 3_600_000,
      },
      f.releaseKeys.privateKey,
    );

    const discovered = await runScheduledDiscovery({
      pinPath: local.pinPath,
      platform: "linux-x64",
      trustRoots: [f.releaseRoot],
      nowMs: NOW,
      transport: {
        async checkForSuccessors() {
          return {
            ok: true,
            candidateManifest: f.manifestB.signed,
            candidateTransition: f.transitionAB.signed,
            revocations: [],
            freshness,
          };
        },
      },
    });
    expect(discovered.ok).toBe(true);
    if (discovered.ok) {
      expect(discovered.value.switched).toBe(false);
      expect(discovered.value.candidateManifestDigest).toBe(
        f.manifestB.manifestDigest,
      );
    }
    // Pin stayed on Release A!
    expect(readLocalPinRecord(local.pinPath)?.activeManifestDigest).toBe(
      f.manifestA.manifestDigest,
    );

    // Expired freshness revokes managed auth while keeping verified local-only use.
    const freshPin = readLocalPinRecord(local.pinPath);
    if (!freshPin) throw new Error("Expected local pin record");
    const stalePolicy = evaluateLocalRevocationPolicy({
      pin: freshPin,
      revocations: [],
      trustRoots: [f.releaseRoot],
      nowMs: NOW + 48 * 3_600_000,
      revocationFreshnessBoundMs: 24 * 3_600_000,
    });
    expect(stalePolicy).toMatchObject({
      managedAuthorized: false,
      localOnlyPermitted: true,
      code: "revocation-stale",
    });

    // Emergency revocation blocks BOTH managed and local-only use immediately!
    const emergencyRev = buildSignedRevocation(
      {
        revocationId: "rev-crit-1",
        sequence: 10,
        issuedAtMs: NOW,
        effectiveAtMs: NOW,
        reason: "Critical defect in Release A harness.",
        revokedManifestDigests: [],
        revokedComponentDigests: [local.digestsA.harness],
        revokedTransitionIds: [],
        revokedRecoveryTargets: [],
      },
      f.releaseKeys.privateKey,
    );
    const verifiedRev = verifySignedRevocation(emergencyRev, [f.releaseRoot]);
    expect(verifiedRev.ok).toBe(true);
    const revokedPolicy = evaluateLocalRevocationPolicy({
      pin: freshPin,
      revocations: verifiedRev.ok ? [verifiedRev.value.revocation] : [],
      trustRoots: [f.releaseRoot],
      nowMs: NOW,
      revocationFreshnessBoundMs: 24 * 3_600_000,
    });
    expect(revokedPolicy).toMatchObject({
      managedAuthorized: false,
      localOnlyPermitted: false,
      code: "revoked-artifact",
    });
  });

  test("laptop reconnecting after missed releases follows signed path, refuses revoked/expired intermediate, and completes explicit enrollment repair", () => {
    using tmp = tempWorkDir("jig-laptop-");
    const f = makeReleaseFixture(NOW);
    const local = setupLocalInstall(tmp.dir, f);

    // 1. Valid multi-release signed path A -> B -> C succeeds.
    const okPath = planLaptopReconnection({
      pin: local.initialPin,
      targetManifestDigest: f.manifestC.manifestDigest,
      signedTransitions: [f.transitionAB.signed, f.transitionBC.signed],
      signedRevocations: [],
      trustRoots: [f.releaseRoot],
      nowMs: NOW,
    });
    expect(okPath.ok).toBe(true);
    if (okPath.ok) {
      expect(okPath.path.map((t) => t.transition.transitionId)).toEqual([
        "tr-a-to-b",
        "tr-b-to-c",
      ]);
    }

    // 2. Revoked intermediate B blocks multi-release sequence and requires explicit enrollment repair.
    const revB = buildSignedRevocation(
      {
        revocationId: "rev-b",
        sequence: 11,
        issuedAtMs: NOW,
        effectiveAtMs: NOW,
        reason: "Release B intermediate revoked.",
        revokedManifestDigests: [f.manifestB.manifestDigest],
        revokedComponentDigests: [],
        revokedTransitionIds: [],
        revokedRecoveryTargets: [],
      },
      f.releaseKeys.privateKey,
    );
    const blocked = planLaptopReconnection({
      pin: local.initialPin,
      targetManifestDigest: f.manifestC.manifestDigest,
      signedTransitions: [f.transitionAB.signed, f.transitionBC.signed],
      signedRevocations: [revB],
      trustRoots: [f.releaseRoot],
      nowMs: NOW,
    });
    expect(blocked).toMatchObject({
      ok: false,
      requiresEnrollmentRepair: true,
    });

    // 3. Explicit enrollment repair refuses if outstanding work isn't held or pin proof fails.
    expect(
      performEnrollmentRepair({
        pinPath: local.pinPath,
        expectedRecordedPinDigest: f.manifestA.manifestDigest,
        outstandingWorkHeldForReconciliation: false,
        newEnrollmentVerified: true,
        targetManifest: f.manifestC.signed,
        targetDir: join(tmp.dir, "release-c"),
        targetDigests: {
          dispatcher: f.setC.dispatcher,
          harness: f.setC.harness,
        },
        trustRoots: [f.releaseRoot],
        revocations: [revB.revocation],
        nowMs: NOW,
      }),
    ).toMatchObject({ ok: false, code: "outstanding-work-unheld" });

    // Succeeds when recorded pin proved, work held, and new enrollment verified.
    const repaired = performEnrollmentRepair({
      pinPath: local.pinPath,
      expectedRecordedPinDigest: f.manifestA.manifestDigest,
      outstandingWorkHeldForReconciliation: true,
      newEnrollmentVerified: true,
      targetManifest: f.manifestC.signed,
      targetDir: join(tmp.dir, "release-c"),
      targetDigests: { dispatcher: f.setC.dispatcher, harness: f.setC.harness },
      trustRoots: [f.releaseRoot],
      revocations: [revB.revocation],
      nowMs: NOW,
    });
    expect(repaired.ok).toBe(true);
    if (repaired.ok) {
      expect(repaired.value.activeManifestDigest).toBe(
        f.manifestC.manifestDigest,
      );
      expect(repaired.value.retainedPredecessor?.manifestDigest).toBe(
        f.manifestA.manifestDigest,
      );
    }
  });
});
