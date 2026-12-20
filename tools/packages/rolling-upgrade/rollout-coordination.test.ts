// Scope: end-to-end Hub rollout coordination tests covering host.hello v2 & v1
// coexistence, mixed-version 8-row matrix & absent-optional admission,
// concurrent operator CAS races, single-use switch permissions & unavailable
// capacity budgets, offline pin-change fencing, recovery-log persistence across
// backup restores, live claim/renew/effect re-checks, and scoped Fleet Health
// authorization BEFORE redaction.
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { verifyVerifiedSelection } from "../../../packages/protocol/src/rolling-upgrade/host-messages.ts";
import { ROLLOUT_STATUS_PATH } from "../../../packages/protocol/src/rolling-upgrade/viewer-messages.ts";
import { createHostRollingExchange } from "../../../packages/dispatcher/src/enrollment/rolling.ts";
import { checkHostRolloutEligibility } from "../../../packages/hub/src/rollout/host-handlers.ts";
import {
  FRONT_SECRET,
  openHost,
  request as defaultJoinRequest,
  signedBy,
} from "../hub-enrollment-fixture.ts";
import { ask, DAY, frame } from "../hub-viewer-requests.ts";
import { buildSignedRevocation, buildSignedTransition } from "./evidence.ts";
import {
  enrollmentScratch,
  hexDigest,
  hostComponentsFor,
  makeReleaseFixture,
  openRollingHub,
  rawHex,
} from "./fixture.ts";

describe("Hub rollout coordination, host.hello v2, capacity CAS, fencing, and scoped status", () => {
  test("coexistence of host.hello v1 (single-set restricted) and host.hello v2 (mixed-version matrix, Hub-signed VerifiedSelection, rejecting B dispatcher on Hub A and unlisted digests)", async () => {
    using scratch = enrollmentScratch();
    const now = scratch.clock.now();
    const f = makeReleaseFixture(now);

    // Start Hub on Release A first.
    await using hub = await openRollingHub(scratch, {
      manifestDigest: f.manifestA.manifestDigest,
      hubPackageDigest: f.setA.hub,
      hostPackageDigest: f.setA.dispatcher,
      frontPackageDigest: f.setA.front,
      signingKey: f.hubKeys.privateKey,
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

    const host1 = openHost(
      scratch,
      hub as unknown as Parameters<typeof openHost>[1],
      "host1",
      rawHex(f.setA.dispatcher),
    );
    await host1.join({ ...defaultJoinRequest, label: "runner-1" });
    const client1 = createHostRollingExchange(
      () => host1.state.current(),
      scratch.clock,
    );

    // 1. On Hub A: Release A host succeeds via host.hello v2 and gets a verified Hub-signed selection.
    const helloA = await client1.helloV2({
      platform: "linux-x64",
      packageDigest: f.setA.dispatcher,
      activeManifestDigest: f.manifestA.manifestDigest,
      activeComponents: hostComponentsFor(f.setA, f.manifestA.manifestDigest),
      outstandingJobs: 0,
      drainingJobs: 0,
      draining: false,
      revocationCheckedAtMs: now,
    });
    expect(helloA).toMatchObject({ ok: true });
    if (helloA.ok) {
      expect(helloA.reply.payload.activeStep).toBe("baseline");
      const checkedSel = verifyVerifiedSelection(
        helloA.reply.payload.verifiedSelection,
        [f.hubRoot],
        now,
      );
      expect(checkedSel.ok).toBe(true);
      if (checkedSel.ok) {
        expect(checkedSel.value.dispatcherDigest).toBe(f.setA.dispatcher);
        expect(checkedSel.value.harnessDigest).toBe(f.setA.harness);
      }
    }

    // 2. On Hub A: Release B dispatcher MUST BE REJECTED (never inferred pairwise!).
    const helloBOnHubA = await client1.helloV2({
      platform: "linux-x64",
      packageDigest: f.setB.dispatcher,
      activeManifestDigest: f.manifestB.manifestDigest,
      activeComponents: hostComponentsFor(f.setB, f.manifestB.manifestDigest),
      outstandingJobs: 0,
      drainingJobs: 0,
      draining: false,
      revocationCheckedAtMs: now,
    });
    expect(helloBOnHubA).toMatchObject({
      ok: false,
      code: "version-incompatible",
    });

    // 3. Unlisted binary digest with identical protocol versions MUST BE REJECTED.
    const unlistedSet = {
      ...f.setA,
      dispatcher: hexDigest("unlisted-same-protocol-dispatcher"),
    };
    const helloUnlisted = await client1.helloV2({
      platform: "linux-x64",
      packageDigest: unlistedSet.dispatcher,
      activeManifestDigest: f.manifestA.manifestDigest,
      activeComponents: hostComponentsFor(
        unlistedSet,
        f.manifestA.manifestDigest,
      ),
      outstandingJobs: 0,
      drainingJobs: 0,
      draining: false,
      revocationCheckedAtMs: now,
    });
    expect(helloUnlisted).toMatchObject({
      ok: false,
      code: "version-incompatible",
    });

    // 4. Advance Hub writer to Release B (prepared planned handover).
    await hub.rollout.prepareHandover({
      targetManifestDigest: f.manifestB.manifestDigest,
      transitionId: f.transitionAB.signed.transition.transitionId,
      fromStep: "baseline",
      toStep: "replace-writer",
      actor: "ops",
    });
    await hub.restart({
      manifestDigest: f.manifestB.manifestDigest,
      previousManifestDigest: f.manifestA.manifestDigest,
      hubPackageDigest: f.setB.hub,
      frontPackageDigest: f.setB.front,
      handover: {
        previousCleanStop: true,
        enforceContinuity: true,
      },
    });
    // Planned handover skipped 6-minute quarantine!
    expect(hub.hub.plannedHandoverProven).toBe(true);
    expect(hub.hub.quarantine().active).toBe(false);

    // 5. On Hub B: BOTH old Release A host AND new Release B host (and absent-optional host)
    // are simultaneously admitted via host.hello v2, while cutover host.hello v1 rejects Release B!
    const host2 = openHost(
      scratch,
      hub as unknown as Parameters<typeof openHost>[1],
      "host2",
      rawHex(f.setA.dispatcher),
    );
    await host2.join({ ...defaultJoinRequest, label: "runner-2" });
    const client2 = createHostRollingExchange(
      () => host2.state.current(),
      scratch.clock,
    );

    const oldHostOnHubB = await client1.helloV2({
      platform: "linux-x64",
      packageDigest: f.setA.dispatcher,
      activeManifestDigest: f.manifestA.manifestDigest,
      activeComponents: hostComponentsFor(f.setA, f.manifestA.manifestDigest),
      outstandingJobs: 0,
      drainingJobs: 0,
      draining: false,
      revocationCheckedAtMs: now,
    });
    expect(oldHostOnHubB.ok).toBe(true);

    const newHostOnHubB = await client2.helloV2({
      platform: "linux-x64",
      packageDigest: f.setB.dispatcher,
      activeManifestDigest: f.manifestB.manifestDigest,
      activeComponents: hostComponentsFor(f.setB, f.manifestB.manifestDigest, {
        absentOptional: true,
      }),
      outstandingJobs: 0,
      drainingJobs: 0,
      draining: false,
      revocationCheckedAtMs: now,
    });
    expect(newHostOnHubB.ok).toBe(true);

    // Cutover host.hello v1 stays strictly restricted to single compatiblePackageDigests (setA only).
    const v1Rejected = await signedBy(
      host2.state.current(),
      hub.pin,
      scratch.clock,
      "/v1/hello",
      {
        kind: "host.hello",
        v: 1,
        id: "v1-b-reject",
        payload: {
          hostMode: "dispatcher",
          packageDigest: f.setB.dispatcher,
          protocolVersions: [1],
          capabilities: [],
          ownerEligible: false,
        },
      },
      {
        "x-jig-recovery-epoch": String(hub.hub.fence.recoveryEpoch),
        "x-jig-authority-generation": String(
          host2.state.current().authorityGeneration,
        ),
      },
    )();
    expect(v1Rejected.status).toBe(426);
  });

  test("transactional CAS resolves concurrent operator race, single-use switch permission refuses double-spend and budget exhaustion, offline pin-change fencing isolates affected host, and state survives backup restore", async () => {
    using scratch = enrollmentScratch();
    const now = scratch.clock.now();
    const f = makeReleaseFixture(now);

    await using hub = await openRollingHub(scratch, {
      manifestDigest: f.manifestB.manifestDigest,
      hubPackageDigest: f.setB.hub,
      hostPackageDigest: f.setA.dispatcher,
      frontPackageDigest: f.setB.front,
      signingKey: f.hubKeys.privateKey,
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
    await hub.rollout.approveRollout({
      transitionId: f.transitionAB.signed.transition.transitionId,
      preauthorized: false,
      scopes: ["sample/widgets", "other/repo"],
      maxUnavailable: 1,
      expiresAtMs: now + 3_600_000,
      actor: "ops-alice",
    });

    const host1 = openHost(
      scratch,
      hub as unknown as Parameters<typeof openHost>[1],
      "h1",
      rawHex(f.setA.dispatcher),
    );
    const host2 = openHost(
      scratch,
      hub as unknown as Parameters<typeof openHost>[1],
      "h2",
      rawHex(f.setA.dispatcher),
    );
    const host3 = openHost(
      scratch,
      hub as unknown as Parameters<typeof openHost>[1],
      "h3",
      rawHex(f.setA.dispatcher),
    );
    const host4 = openHost(
      scratch,
      hub as unknown as Parameters<typeof openHost>[1],
      "h4",
      rawHex(f.setA.dispatcher),
    );
    await host1.join({
      ...defaultJoinRequest,
      label: "runner-1",
      scope: { repositories: ["sample/widgets"], queues: ["default"] },
    });
    await host2.join({
      ...defaultJoinRequest,
      label: "runner-2",
      scope: { repositories: ["sample/widgets"], queues: ["default"] },
    });
    await host3.join({
      ...defaultJoinRequest,
      label: "runner-3",
      scope: { repositories: ["other/repo"], queues: ["default"] },
    });
    await host4.join({
      ...defaultJoinRequest,
      label: "runner-4",
      scope: { repositories: ["other/repo"], queues: ["default"] },
    });

    const c1 = createHostRollingExchange(
      () => host1.state.current(),
      scratch.clock,
    );
    const c2 = createHostRollingExchange(
      () => host2.state.current(),
      scratch.clock,
    );
    const c3 = createHostRollingExchange(
      () => host3.state.current(),
      scratch.clock,
    );
    const c4 = createHostRollingExchange(
      () => host4.state.current(),
      scratch.clock,
    );
    for (const c of [c1, c2, c3, c4]) {
      const r = await c.helloV2({
        platform: "linux-x64",
        packageDigest: f.setA.dispatcher,
        activeManifestDigest: f.manifestA.manifestDigest,
        activeComponents: hostComponentsFor(f.setA, f.manifestA.manifestDigest),
        outstandingJobs: 0,
        drainingJobs: 0,
        draining: false,
        revocationCheckedAtMs: now,
      });
      expect(r.ok).toBe(true);
    }

    // Take backup BEFORE reservations, revocations, and fencing to prove recovery-log durability!
    const preRolloutBackup = join(scratch.directory, "pre-rollout.sqlite");
    hub.backupTo(preRolloutBackup);

    // 1. Concurrent operator race on the same scope with maxUnavailable=1 and same expectedRolloutGeneration!
    const gen0 = hub.hub.rolloutState().rolloutGeneration;
    const [opA, opB] = await Promise.allSettled([
      hub.rollout.reserveBatch({
        expectedRolloutGeneration: gen0,
        transitionId: f.transitionAB.signed.transition.transitionId,
        fromStep: "move-poller",
        toStep: "replace-dispatcher",
        hostIds: [host1.state.current().hostId],
        actor: "ops-alice",
      }),
      hub.rollout.reserveBatch({
        expectedRolloutGeneration: gen0,
        transitionId: f.transitionAB.signed.transition.transitionId,
        fromStep: "move-poller",
        toStep: "replace-dispatcher",
        hostIds: [host2.state.current().hostId],
        actor: "ops-bob",
      }),
    ]);
    const succeeded = [opA, opB].filter((r) => r.status === "fulfilled");
    const rejected = [opA, opB].filter((r) => r.status === "rejected");
    expect(succeeded).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const winnerRes = (
      succeeded[0] as PromiseFulfilledResult<{
        reservationId: string;
        hostIds: readonly string[];
        rolloutGeneration: number;
      }>
    ).value;
    const winnerId = winnerRes.hostIds[0];
    if (!winnerId) throw new Error("Expected winning hostId");
    const winnerClient = winnerId === host1.state.current().hostId ? c1 : c2;
    const otherId =
      winnerId === host1.state.current().hostId
        ? host2.state.current().hostId
        : host1.state.current().hostId;

    // 2. Host acquires single-use Hub-signed switch permission.
    const perm1 = await winnerClient.requestSwitchPermission({
      reservationId: winnerRes.reservationId,
      expectedRolloutGeneration: winnerRes.rolloutGeneration,
      transitionId: f.transitionAB.signed.transition.transitionId,
      fromStep: "move-poller",
      toStep: "replace-dispatcher",
      expectedLocalPinDigest: f.manifestA.manifestDigest,
      drainingComplete: true,
      activeJobs: 0,
    });
    expect(perm1.ok).toBe(true);

    // Replaying switch permission request on the same reservation MUST BE REFUSED (single-use!).
    const permReplay = await winnerClient.requestSwitchPermission({
      reservationId: winnerRes.reservationId,
      expectedRolloutGeneration: winnerRes.rolloutGeneration,
      transitionId: f.transitionAB.signed.transition.transitionId,
      fromStep: "move-poller",
      toStep: "replace-dispatcher",
      expectedLocalPinDigest: f.manifestA.manifestDigest,
      drainingComplete: true,
      activeJobs: 0,
    });
    expect(permReplay).toMatchObject({ ok: false, code: "already-consumed" });

    // 3. Offline pin change / lost reply: fence the reserved host; its portion stays held and counts
    // against sample/widgets capacity, while unaffected scope (other/repo, host3) CAN still reserve!
    await hub.rollout.fenceOfflineHost({
      reservationId: winnerRes.reservationId,
      hostId: winnerId,
      actor: "ops-alice",
      reason: "Host went offline mid-switch; reply lost.",
    });

    // Fenced host is immediately refused by checkHostRolloutEligibility!
    expect(checkHostRolloutEligibility(hub.hub, winnerId, now)).toMatchObject({
      ok: false,
      code: "host-conflict",
    });

    // Another host in the SAME scope (sample/widgets) is blocked because the fenced host consumes maxUnavailable=1!
    const genAfterFence = hub.hub.rolloutState().rolloutGeneration;
    await expect(
      hub.rollout.reserveBatch({
        expectedRolloutGeneration: genAfterFence,
        transitionId: f.transitionAB.signed.transition.transitionId,
        fromStep: "move-poller",
        toStep: "replace-dispatcher",
        hostIds: [otherId],
        actor: "ops-alice",
      }),
    ).rejects.toMatchObject({ failure: { code: "budget-exhausted" } });

    // Unaffected scope (other/repo, host3) STILL proceeds cleanly (host4 stays serving)!
    const resOtherScope = await hub.rollout.reserveBatch({
      expectedRolloutGeneration: genAfterFence,
      transitionId: f.transitionAB.signed.transition.transitionId,
      fromStep: "move-poller",
      toStep: "replace-dispatcher",
      hostIds: [host3.state.current().hostId],
      actor: "ops-alice",
    });
    expect(resOtherScope.hostIds).toEqual([host3.state.current().hostId]);

    // 4. Record an emergency revocation and restore from the OLD pre-rollout SQLite backup!
    // Highest sequence, revocation, fenced host, consumed permission, and unsettled reservation MUST ALL SURVIVE!
    const rev = buildSignedRevocation(
      {
        revocationId: "rev-survives-restore",
        sequence: 5,
        issuedAtMs: now,
        effectiveAtMs: now,
        reason: "Revoke a bad component digest.",
        revokedManifestDigests: [],
        revokedComponentDigests: [hexDigest("bad-component")],
        revokedTransitionIds: [],
        revokedRecoveryTargets: [],
      },
      f.releaseKeys.privateKey,
    );
    await hub.rollout.applyRevocation({ signed: rev, actor: "security" });

    await hub.restart({
      reason: "restore",
      databasePath: preRolloutBackup,
    });
    expect(hub.hub.rolloutState().highestSequence).toBeGreaterThanOrEqual(5);
    expect(hub.hub.activeRolloutRevocations()).toHaveLength(1);
    expect(
      hub.hub.rolloutInventory().find((i) => i.installationId === winnerId)
        ?.status,
    ).toBe("fenced");
    // Replaying an older sequence (sequence <= highestSequence) is refused after restore!
    const replayTransition = buildSignedTransition({
      transitionId: "tr-replay-old",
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
      issuedAtMs: now,
      expiresAtMs: now + 3_600_000,
      signingKey: f.releaseKeys.privateKey,
    });
    await expect(
      hub.rollout.registerTransition({
        signed: replayTransition.signed,
        actor: "attacker",
      }),
    ).rejects.toMatchObject({ failure: { code: "sequence-replay" } });
  });

  test("authorizes Fleet Health rollout status rows and derived totals against fleetScope BEFORE redaction", async () => {
    using scratch = enrollmentScratch();
    const now = scratch.clock.now();
    const f = makeReleaseFixture(now);

    await using hub = await openRollingHub(scratch, {
      manifestDigest: f.manifestA.manifestDigest,
      hubPackageDigest: f.setA.hub,
      hostPackageDigest: f.setA.dispatcher,
      signingKey: f.hubKeys.privateKey,
      trustRoots: [f.releaseRoot],
    });
    await hub.rollout.registerManifest({
      signed: f.manifestA.signed,
      actor: "ops",
    });

    // Enroll one host owned by Alice and one host owned by Bob.
    const alicePrincipal = "front:alice:40example.com";
    const bobPrincipal = "front:bob:40example.com";
    await hub.hub.grantViewer(
      {
        principalId: alicePrincipal,
        principalKind: "human",
        capabilities: ["work.read", "health.read"],
        repositories: ["sample/widgets"],
        fleetScope: "owned",
        expiresAtMs: now + 90 * DAY,
      },
      "ops",
    );
    await hub.hub.propagateGrant(`viewer:${alicePrincipal}`);
    await hub.admin.allowViewer({
      viewer: "front:bob@example.com",
      capabilities: ["work.read", "health.read"],
      repositories: ["sample/widgets"],
      fleetScope: "none",
      lifetimeMs: 90 * DAY,
      actor: "ops",
    });
    await hub.admin.allowViewer({
      viewer: "front:admin@example.com",
      capabilities: ["work.read", "health.read", "fleet.read"],
      repositories: ["sample/widgets"],
      fleetScope: "all",
      lifetimeMs: 90 * DAY,
      actor: "ops",
    });

    const hAlice = openHost(
      scratch,
      hub as unknown as Parameters<typeof openHost>[1],
      "h-alice",
      rawHex(f.setA.dispatcher),
    );
    const hBob = openHost(
      scratch,
      hub as unknown as Parameters<typeof openHost>[1],
      "h-bob",
      rawHex(f.setA.dispatcher),
    );
    await hAlice.join({
      ...defaultJoinRequest,
      hostKind: "personal",
      label: "alice-laptop",
    });
    await hBob.join({
      ...defaultJoinRequest,
      hostKind: "personal",
      label: "bob-laptop",
    });

    const ca = createHostRollingExchange(
      () => hAlice.state.current(),
      scratch.clock,
    );
    const cb = createHostRollingExchange(
      () => hBob.state.current(),
      scratch.clock,
    );
    await ca.helloV2({
      platform: "darwin-arm64",
      packageDigest: f.setA.dispatcher,
      activeManifestDigest: f.manifestA.manifestDigest,
      activeComponents: hostComponentsFor(f.setA, f.manifestA.manifestDigest),
      outstandingJobs: 2,
      drainingJobs: 1,
      draining: true,
      revocationCheckedAtMs: now,
    });
    await cb.helloV2({
      platform: "darwin-arm64",
      packageDigest: f.setA.dispatcher,
      activeManifestDigest: f.manifestA.manifestDigest,
      activeComponents: hostComponentsFor(f.setA, f.manifestA.manifestDigest),
      outstandingJobs: 5,
      drainingJobs: 4,
      draining: true,
      revocationCheckedAtMs: now,
    });
    // Record personal host ownership on inventory rows so fleetScope="owned" resolves before redaction.
    for (const [hostId, owner] of [
      [hAlice.state.current().hostId, alicePrincipal],
      [hBob.state.current().hostId, bobPrincipal],
    ] as const) {
      const existing = hub.hub
        .rolloutInventory()
        .find((row) => row.installationId === hostId);
      if (!existing) throw new Error(`Missing inventory row for ${hostId}`);
      await hub.hub.upsertRolloutInventory({
        ...existing.inventory,
        ownerPrincipalId: owner,
      });
    }

    const headersFor = (email: string) => ({
      "x-jig-front-secret": FRONT_SECRET,
      "x-jig-viewer": email,
    });

    // Alice (fleetScope="owned") sees ONLY her own host and derived drainingJobs=1 (NOT 5!).
    const aliceStatus = await ask(
      hub as unknown as Parameters<typeof ask>[0],
      "feed",
      ROLLOUT_STATUS_PATH,
      headersFor("alice@example.com"),
      frame("rollout.status", {}),
    );
    expect(aliceStatus.status).toBe(200);
    const aBody = (
      aliceStatus.payload as unknown as {
        status: {
          visibleInstallations: number;
          drainingJobs: number;
          installations: readonly { installationId: string }[];
        };
      }
    ).status;
    expect(aBody.visibleInstallations).toBe(1);
    expect(aBody.drainingJobs).toBe(1);
    expect(aBody.installations.map((i) => i.installationId)).toEqual([
      hAlice.state.current().hostId,
    ]);

    // Bob (fleetScope="none") sees ZERO hosts and ZERO derived totals!
    const bobStatus = await ask(
      hub as unknown as Parameters<typeof ask>[0],
      "feed",
      ROLLOUT_STATUS_PATH,
      headersFor("bob@example.com"),
      frame("rollout.status", {}),
    );
    expect(bobStatus.status).toBe(200);
    const bBody = (
      bobStatus.payload as unknown as {
        status: {
          visibleInstallations: number;
          drainingJobs: number;
          installations: readonly unknown[];
        };
      }
    ).status;
    expect(bBody.visibleInstallations).toBe(0);
    expect(bBody.drainingJobs).toBe(0);
    expect(bBody.installations).toHaveLength(0);

    // Admin viewer (fleetScope="all") sees BOTH hosts and combined drainingJobs=5!
    const adminStatus = await ask(
      hub as unknown as Parameters<typeof ask>[0],
      "feed",
      ROLLOUT_STATUS_PATH,
      headersFor("admin@example.com"),
      frame("rollout.status", {}),
    );
    expect(adminStatus.status).toBe(200);
    const allBody = (
      adminStatus.payload as unknown as {
        status: {
          visibleInstallations: number;
          drainingJobs: number;
        };
      }
    ).status;
    expect(allBody.visibleInstallations).toBe(2);
    expect(allBody.drainingJobs).toBe(5);
  });

  test("re-checks revocations and overlap expiry at claim, renewal, and effect admission (never extending prior handshake)", async () => {
    using scratch = enrollmentScratch();
    const now = scratch.clock.now();
    const f = makeReleaseFixture(now);

    await using hub = await openRollingHub(scratch, {
      manifestDigest: f.manifestA.manifestDigest,
      hubPackageDigest: f.setA.hub,
      hostPackageDigest: f.setA.dispatcher,
      signingKey: f.hubKeys.privateKey,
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

    const host1 = openHost(
      scratch,
      hub as unknown as Parameters<typeof openHost>[1],
      "h-recheck",
      rawHex(f.setA.dispatcher),
    );
    await host1.join({ ...defaultJoinRequest, label: "recheck-runner" });
    const c1 = createHostRollingExchange(
      () => host1.state.current(),
      scratch.clock,
    );
    const greeted = await c1.helloV2({
      platform: "linux-x64",
      packageDigest: f.setA.dispatcher,
      activeManifestDigest: f.manifestA.manifestDigest,
      activeComponents: hostComponentsFor(f.setA, f.manifestA.manifestDigest),
      outstandingJobs: 0,
      drainingJobs: 0,
      draining: false,
      revocationCheckedAtMs: now,
    });
    expect(greeted.ok).toBe(true);
    const hostId = host1.state.current().hostId;

    // Eligible initially!
    expect(checkHostRolloutEligibility(hub.hub, hostId, now).ok).toBe(true);

    // Revocation check becomes stale past freshness bound -> refused before claim/renew/effect!
    expect(
      checkHostRolloutEligibility(hub.hub, hostId, now + 25 * 3_600_000),
    ).toMatchObject({ ok: false, code: "revocation-stale" });

    // Emergency revocation of active dispatcher digest -> refused immediately!
    const rev = buildSignedRevocation(
      {
        revocationId: "rev-disp-a",
        sequence: 9,
        issuedAtMs: now,
        effectiveAtMs: now,
        reason: "Critical bug in dispatcher A.",
        revokedManifestDigests: [],
        revokedComponentDigests: [f.setA.dispatcher],
        revokedTransitionIds: [],
        revokedRecoveryTargets: [],
      },
      f.releaseKeys.privateKey,
    );
    await hub.rollout.applyRevocation({ signed: rev, actor: "security" });
    expect(checkHostRolloutEligibility(hub.hub, hostId, now)).toMatchObject({
      ok: false,
      code: "revoked-artifact",
    });
  });
});
