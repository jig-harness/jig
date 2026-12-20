// Scope: end-to-end Hub tests for viewer exchange-version binding, advisory-only
// browser packageDigest, immediate credential revocation (`admin.revoke`), and
// exchange-version withdrawal invalidating sessions, cursors, and held polls
// across Hub restarts and backup restores.
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { ROLLOUT_STATUS_PATH } from "../../../packages/protocol/src/rolling-upgrade/viewer-messages.ts";
import {
  ALICE,
  asAlice,
  ask,
  DAY,
  frame,
  refused,
  terms,
} from "../hub-viewer-requests.ts";
import {
  enrollmentScratch,
  hexDigest,
  makeReleaseFixture,
  openRollingHub,
} from "./fixture.ts";

describe("viewer exchange-version binding, advisory browser digest, revocation, and withdrawal", () => {
  test("browser packageDigest is advisory-only, locates candidate sessions, and admin.revoke immediately closes held polls", async () => {
    using scratch = enrollmentScratch({ realTime: true });
    const f = makeReleaseFixture(scratch.clock.now());
    await using hub = await openRollingHub(scratch, {
      manifestDigest: f.manifestA.manifestDigest,
      hubPackageDigest: f.setA.hub,
      hostPackageDigest: f.setA.dispatcher,
      trustRoots: [f.releaseRoot],
    });
    await hub.admin.allowViewer({
      ...terms,
      capabilities: ["work.read", "health.read"],
      fleetScope: "all",
    });

    // Browser sends an unlisted/custom packageDigest: MUST STILL BE ADMITTED (advisory-only)!
    const unlistedDigest = hexDigest("cached-browser-tab-old-build");
    const greeted = await ask(
      hub as unknown as Parameters<typeof ask>[0],
      "feed",
      "/feed/hello",
      asAlice,
      frame("viewer.hello", {
        clientKind: "browser",
        protocolVersions: [1],
        packageDigest: unlistedDigest,
      }),
    );
    expect(greeted.status).toBe(200);

    // Operator can locate candidate sessions by advisory digest, marked advisoryOnly=true.
    const candidates = hub.rollout.viewerSessions(unlistedDigest);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      advisoryPackageDigest: unlistedDigest,
      advisoryOnly: true,
      exchangeVersion: 1,
    });

    // Take a snapshot and start a held viewer.changes poll.
    const snap = await ask(
      hub as unknown as Parameters<typeof ask>[0],
      "feed",
      "/feed/snapshot",
      asAlice,
      frame("viewer.snapshot", { views: ["work", "merge", "inbox"] }),
    );
    expect(snap.status).toBe(200);
    const cursor = (snap.payload as unknown as { cursor: string }).cursor;
    expect(typeof cursor).toBe("string");

    const startedAt = performance.now();
    const heldPoll = ask(
      hub as unknown as Parameters<typeof ask>[0],
      "feed",
      "/feed/changes",
      asAlice,
      frame("viewer.changes", { cursor, waitMs: 10_000 }),
    );
    // Let the poll settle into wait state, then revoke Alice.
    await Bun.sleep(40);
    await hub.admin.revokeViewer({ viewer: ALICE, actor: "security-admin" });
    const pollReply = await heldPoll;
    expect(performance.now() - startedAt).toBeLessThan(3_000);
    expect([401, 403]).toContain(pollReply.status);

    // Candidate session list no longer shows revoked sessions.
    expect(hub.rollout.viewerSessions(unlistedDigest)).toHaveLength(0);
  });

  test("withdrawing a viewer exchange version requires a successor, immediately closes held polls with 426, invalidates v1 cursors, and survives backup restore", async () => {
    using scratch = enrollmentScratch({ realTime: true });
    const f = makeReleaseFixture(scratch.clock.now());
    await using hub = await openRollingHub(scratch, {
      manifestDigest: f.manifestA.manifestDigest,
      hubPackageDigest: f.setA.hub,
      hostPackageDigest: f.setA.dispatcher,
      trustRoots: [f.releaseRoot],
    });
    await hub.admin.allowViewer({
      ...terms,
      capabilities: ["work.read", "health.read"],
      fleetScope: "all",
      lifetimeMs: 90 * DAY,
    });

    // Cannot withdraw v1 before an admitted successor exists!
    await expect(
      hub.rollout.withdrawViewerExchange({
        version: 1,
        successorVersion: 2,
        actor: "ops",
      }),
    ).rejects.toMatchObject({ failure: { code: "missing-predecessor" } });

    // Take a backup BEFORE withdrawing v1 so we can prove recovery-log survives backup restore!
    const oldBackupPath = join(scratch.directory, "before-withdraw.sqlite");
    hub.backupTo(oldBackupPath);

    // Client connects on v1 and obtains a snapshot cursor.
    const helloV1 = await ask(
      hub as unknown as Parameters<typeof ask>[0],
      "feed",
      "/feed/hello",
      asAlice,
      frame("viewer.hello", { clientKind: "browser", protocolVersions: [1] }),
    );
    expect(helloV1.status).toBe(200);
    const snapV1 = await ask(
      hub as unknown as Parameters<typeof ask>[0],
      "feed",
      "/feed/snapshot",
      asAlice,
      frame("viewer.snapshot", { views: ["work", "merge", "inbox"] }),
    );
    expect(snapV1.status).toBe(200);
    const cursorV1 = (snapV1.payload as unknown as { cursor: string }).cursor;

    // Start a held long poll on v1.
    const pollStart = performance.now();
    const heldPoll = ask(
      hub as unknown as Parameters<typeof ask>[0],
      "feed",
      "/feed/changes",
      asAlice,
      frame("viewer.changes", { cursor: cursorV1, waitMs: 10_000 }),
    );
    await Bun.sleep(40);

    // Admit successor v2, then withdraw v1!
    await hub.rollout.admitViewerExchange({ version: 2, actor: "ops" });
    await hub.rollout.withdrawViewerExchange({
      version: 1,
      successorVersion: 2,
      actor: "ops",
    });

    // Held poll wakes immediately and closes with 426 version-incompatible!
    const closed = await heldPoll;
    expect(performance.now() - pollStart).toBeLessThan(3_000);
    expect(closed).toEqual(refused(426, "version-incompatible"));

    // Subsequent snapshot, work.list, and rollout.status on the withdrawn v1 session are ALL refused with 426!
    expect(
      await ask(
        hub as unknown as Parameters<typeof ask>[0],
        "feed",
        "/feed/snapshot",
        asAlice,
        frame("viewer.snapshot", { views: ["work"] }),
      ),
    ).toEqual(refused(426, "version-incompatible"));
    expect(
      await ask(
        hub as unknown as Parameters<typeof ask>[0],
        "feed",
        ROLLOUT_STATUS_PATH,
        asAlice,
        frame("rollout.status", {}),
      ),
    ).toEqual(refused(426, "version-incompatible"));
    expect(
      await ask(
        hub as unknown as Parameters<typeof ask>[0],
        "feed",
        "/feed/hello",
        asAlice,
        frame("viewer.hello", { clientKind: "browser", protocolVersions: [1] }),
      ),
    ).toEqual(refused(426, "version-incompatible"));

    // Reloaded client negotiating v2 succeeds on viewer.hello, snapshot, and rollout.status,
    // while attempting to reuse the old v1 cursor on the v2 session is STILL refused!
    const helloV2 = await ask(
      hub as unknown as Parameters<typeof ask>[0],
      "feed",
      "/feed/hello",
      asAlice,
      frame("viewer.hello", {
        clientKind: "browser",
        protocolVersions: [1, 2],
      }),
    );
    expect(helloV2.status).toBe(200);

    const reusedOldCursor = await ask(
      hub as unknown as Parameters<typeof ask>[0],
      "feed",
      "/feed/changes",
      asAlice,
      frame("viewer.changes", { cursor: cursorV1, waitMs: 0 }),
    );
    expect(reusedOldCursor).toEqual(refused(426, "version-incompatible"));

    const freshV2Snap = await ask(
      hub as unknown as Parameters<typeof ask>[0],
      "feed",
      "/feed/snapshot",
      asAlice,
      frame("viewer.snapshot", { views: ["work"] }),
    );
    expect(freshV2Snap.status).toBe(200);

    const statusV2 = await ask(
      hub as unknown as Parameters<typeof ask>[0],
      "feed",
      ROLLOUT_STATUS_PATH,
      asAlice,
      frame("rollout.status", {}),
    );
    expect(statusV2.status).toBe(200);
    expect(
      (
        statusV2.payload as unknown as {
          status: {
            supportedViewerExchangeVersions: number[];
            withdrawnViewerExchangeVersions: number[];
          };
        }
      ).status,
    ).toMatchObject({
      supportedViewerExchangeVersions: [2],
      withdrawnViewerExchangeVersions: [1],
    });

    // Restore from the OLD backup taken BEFORE v1 was withdrawn: recovery log replays
    // the withdrawal so v1 stays withdrawn even after restore!
    await hub.restart({
      reason: "restore",
      databasePath: oldBackupPath,
    });
    expect(hub.hub.withdrawnViewerExchangeVersions()).toEqual([1]);
    expect(hub.hub.admittedViewerExchangeVersions()).toEqual([2]);
    expect(
      await ask(
        hub as unknown as Parameters<typeof ask>[0],
        "feed",
        "/feed/hello",
        asAlice,
        frame("viewer.hello", { clientKind: "browser", protocolVersions: [1] }),
      ),
    ).toEqual(refused(426, "version-incompatible"));
  });
});
