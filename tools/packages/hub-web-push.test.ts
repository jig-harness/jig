// Scope: end-to-end and adversarial tests for Hub Web Push (issue #4205):
// - Hub starts unchanged without a VAPID key; `push-init` creates 0600 key without printing it
// - Origin + CSRF enforcement, 10-device cap, strict per-viewer isolation
// - Backup exclusion (neither VAPID key nor subscriptions enter SQLite backups)
// - Event kinds (pr-ready, publication-waiting, need-parked), dedup across restarts/sweeps
// - Burst coalescing (200 parked decisions -> 1 summary) and old-backlog suppression
// - Live grant/repo/revocation/logout/host-visibility re-verification right before send
// - Slow, 404, 410, 429, 500 push service never delays Hub work; 404/410 deletes immediately
// - Lock-screen privacy (no repo name, title, comment, code, or secret)
// - O(1) incremental inspection (no scan over all items per send)
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { journalGenesis } from "../../packages/protocol/src/effect-journal.ts";
import type { PushNotificationPayload } from "../../packages/protocol/src/web-push.ts";
import { pushStorePath } from "../../packages/hub/src/push/store.ts";
import type {
  RawPushRequest,
  RawPushResponse,
} from "../../packages/hub/src/push/transport.ts";
import { writeBackup } from "../../packages/hub/src/storage/backup.ts";
import { assignment, branch } from "../design/hub-storage-fixture.ts";
import { enrollmentScratch, ORIGIN } from "./hub-enrollment-fixture.ts";
import {
  ALICE,
  asAlice,
  ask,
  browser,
  frame,
  refused,
  signIn,
  terms,
} from "./hub-viewer-requests.ts";
import {
  asBob,
  BOB,
  createEscalatedEffect,
  decryptPush,
  enrollSharedHost,
  keepReadyPull,
  makeDevice,
  makeVapid,
  prepareSourceInput,
  PUBLIC_DNS,
  pushOf,
} from "./hub-web-push-fixture.ts";
import {
  FORGE,
  ISSUE,
  keepIssue,
  openWork,
  PULL,
  SECRETS,
  WIDGETS,
} from "./hub-work-fixture.ts";

describe("Hub Web Push end-to-end", () => {
  test("Hub without VAPID key starts unchanged, creates no push store, and refuses subscribe", async () => {
    using scratch = enrollmentScratch();
    await using hub = await openWork(scratch);
    await hub.admin.allowViewer(terms);
    const alice = await browser(hub);

    expect(existsSync(pushStorePath(hub.config.databasePath))).toBe(false);

    const cfg = await ask(
      hub,
      "feed",
      "/feed/push/config",
      alice,
      frame("push.config", {}),
    );
    expect(cfg.status).toBe(200);
    expect(cfg.payload).toMatchObject({
      enabled: false,
      vapidPublicKey: null,
      activeCount: 0,
      subscription: null,
    });

    const device = makeDevice();
    const sub = await ask(
      hub,
      "feed",
      "/feed/push/subscribe",
      alice,
      frame("push.subscribe", {
        endpoint: "https://fcm.googleapis.com/dev/1",
        keys: device.keys,
        eventKinds: ["pr-ready"],
      }),
    );
    expect(sub).toEqual(refused(404, "not-found"));
  });

  test("push-init CLI creates 0600 VAPID key and never prints private key material", () => {
    using scratch = enrollmentScratch();
    const signingKeyFile = join(scratch.directory, "hub.signing");
    writeFileSync(
      signingKeyFile,
      generateKeyPairSync("ed25519")
        .privateKey.export({ type: "pkcs8", format: "pem" })
        .toString(),
      { mode: 0o600 },
    );
    const configPath = join(scratch.directory, "hub.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        instanceId: "hub-cli-test",
        generation: 1,
        databasePath: join(scratch.directory, "hub.sqlite"),
        signingKeyFile,
        recoveryLogPath: join(scratch.directory, "recovery.sqlite"),
        frontSecretFile: signingKeyFile,
        authMode: "front",
        dashboardOrigin: ORIGIN,
        listeners: {
          webhooks: { hostname: "127.0.0.1", port: 0 },
          feed: { hostname: "127.0.0.1", port: 0 },
          host: { hostname: "127.0.0.1", port: 0 },
        },
        shutdownMs: 5_000,
        expectedPackageDigest: "a".repeat(64),
        compatiblePackageDigests: ["b".repeat(64)],
        expectedManifestDigest: "c".repeat(64),
        relayPath: scratch.directory,
        expectedRelayDigest: "d".repeat(64),
      }),
    );

    const proc = Bun.spawnSync(
      [process.execPath, "packages/hub/src/main.ts", "push-init", configPath],
      { stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(proc, 0, "push-init");
    const stdout = proc.stdout.toString("utf8");
    const stderr = proc.stderr.toString("utf8");
    const out = JSON.parse(stdout) as {
      vapid: { path: string; publicKey: string; created: boolean };
    };
    expect(out.vapid.created).toBe(true);
    expect(out.vapid.publicKey.length).toBe(87);
    expect(statSync(out.vapid.path).mode & 0o777).toBe(0o600);

    const keyFileContent = readFileSync(out.vapid.path, "utf8");
    expect(keyFileContent).toContain("PRIVATE KEY");
    expect(stdout).not.toContain("PRIVATE KEY");
    expect(stderr).not.toContain("PRIVATE KEY");
    const pemBody = keyFileContent
      .split("\n")
      .filter((line) => line && !line.startsWith("---"))
      .join("");
    expect(stdout).not.toContain(pemBody.slice(0, 24));
    expect(stderr).not.toContain(pemBody.slice(0, 24));
  });

  test("enforces Origin + CSRF, 10-device cap, strict per-viewer isolation, and backup exclusion", async () => {
    using scratch = enrollmentScratch();
    const vapid = makeVapid(scratch.directory);
    await using hub = await openWork(scratch, {
      push: {
        vapid,
        lookup: PUBLIC_DNS,
        sendRaw: async () => ({ status: 201, retryAfterHeader: null }),
      },
    });
    await hub.admin.allowViewer(terms);
    await hub.admin.allowViewer({ ...terms, viewer: BOB });
    const alice = await browser(hub, asAlice);
    const bob = await browser(hub, asBob);
    const device = makeDevice();

    for (const [path, body] of [
      ["/feed/push/config", frame("push.config", {})],
      [
        "/feed/push/subscribe",
        frame("push.subscribe", {
          endpoint: "https://fcm.googleapis.com/a/0",
          keys: device.keys,
          eventKinds: ["pr-ready"],
        }),
      ],
      [
        "/feed/push/unsubscribe",
        frame("push.unsubscribe", {
          endpoint: "https://fcm.googleapis.com/a/0",
        }),
      ],
    ] as const) {
      expect(await ask(hub, "feed", path, asAlice, body)).toEqual(
        refused(403, "csrf-failed"),
      );
      expect(
        await ask(
          hub,
          "feed",
          path,
          { ...alice, Origin: "https://evil.example.test" },
          body,
        ),
      ).toEqual(refused(403, "csrf-failed"));
    }

    // Arbitrary non-push public HTTPS destinations are refused at registration.
    expect(
      await ask(
        hub,
        "feed",
        "/feed/push/subscribe",
        alice,
        frame("push.subscribe", {
          endpoint: "https://evil.example.com/ssrf",
          keys: device.keys,
          eventKinds: ["pr-ready"],
        }),
      ),
    ).toEqual(refused(400, "invalid-request"));

    let firstSubId = "";
    for (let i = 0; i < 10; i += 1) {
      const res = await ask(
        hub,
        "feed",
        "/feed/push/subscribe",
        alice,
        frame("push.subscribe", {
          endpoint: `https://fcm.googleapis.com/a/${i}`,
          keys: device.keys,
          eventKinds: ["pr-ready"],
        }),
      );
      expect(res.status).toBe(200);
      if (i === 0)
        firstSubId = (res.payload as unknown as { subscriptionId: string })
          .subscriptionId;
    }
    const eleventh = await ask(
      hub,
      "feed",
      "/feed/push/subscribe",
      alice,
      frame("push.subscribe", {
        endpoint: "https://fcm.googleapis.com/a/10",
        keys: device.keys,
        eventKinds: ["pr-ready"],
      }),
    );
    expect(eleventh).toEqual(refused(409, "budget-exhausted"));

    const bobCfg = await ask(
      hub,
      "feed",
      "/feed/push/config",
      bob,
      frame("push.config", { endpoint: "https://fcm.googleapis.com/a/0" }),
    );
    expect(bobCfg.status).toBe(200);
    expect(bobCfg.payload).toMatchObject({
      subscription: null,
      activeCount: 0,
    });

    const bobDelete = await ask(
      hub,
      "feed",
      "/feed/push/unsubscribe",
      bob,
      frame("push.unsubscribe", { subscriptionId: firstSubId }),
    );
    expect(bobDelete.status).toBe(200);
    expect(bobDelete.payload).toMatchObject({ removed: false });

    const aliceCfg = await ask(
      hub,
      "feed",
      "/feed/push/config",
      alice,
      frame("push.config", { endpoint: "https://fcm.googleapis.com/a/0" }),
    );
    expect(aliceCfg.payload).toMatchObject({
      enabled: true,
      vapidPublicKey: vapid.publicKey,
      activeCount: 10,
      subscription: { subscriptionId: firstSubId, eventKinds: ["pr-ready"] },
    });

    const backupFile = join(scratch.directory, "backup.sqlite");
    await writeBackup(hub.config, backupFile, async () => undefined);
    const backupBytes = readFileSync(backupFile);
    expect(backupBytes.includes(Buffer.from("fcm.googleapis.com"))).toBe(false);
    expect(backupBytes.includes(Buffer.from("PRIVATE KEY"))).toBe(false);
    using backupDb = new Database(backupFile, { readonly: true });
    const tables = backupDb
      .query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type='table'",
      )
      .all()
      .map((r) => r.name);
    // Only the Hub's own seed boundary stays; device subscriptions and
    // delivery receipts remain in the companion store outside the backup.
    expect(tables.filter((name) => name.includes("push")).sort()).toEqual([
      "push_seed_boundary",
      "push_seed_capture",
    ]);
  });

  test("delivers once per transition across repeated webhooks and Hub restarts, suppresses old backlog, and keeps lock screen private", async () => {
    using scratch = enrollmentScratch();
    const vapid = makeVapid(scratch.directory);
    const sent: { endpoint: string; payload: PushNotificationPayload }[] = [];
    const device = makeDevice();

    await using hub = await openWork(scratch, {
      push: {
        vapid,
        lookup: PUBLIC_DNS,
        coalesceMs: 10,
        sendRaw: async (req: RawPushRequest): Promise<RawPushResponse> => {
          sent.push({
            endpoint: req.pinned.url.href,
            payload: decryptPush(req.body, device),
          });
          return { status: 201, retryAfterHeader: null };
        },
      },
    });
    await hub.admin.allowViewer({ ...terms, fleetScope: "all" });

    await keepReadyPull(hub, scratch.clock.now(), {
      prNumber: 1,
      headSha: "1".repeat(40),
      title: "Old backlog PR",
    });
    await pushOf(hub).flush();
    expect(sent).toHaveLength(0);

    const alice = await browser(hub, asAlice);
    const sub = await ask(
      hub,
      "feed",
      "/feed/push/subscribe",
      alice,
      frame("push.subscribe", {
        endpoint: "https://fcm.googleapis.com/alice/phone",
        keys: device.keys,
        eventKinds: [
          "pr-ready",
          "need-parked",
          "followup-failed",
          "publication-waiting",
        ],
      }),
    );
    expect(sub.status).toBe(200);

    await pushOf(hub).flush();
    expect(sent).toHaveLength(0);

    scratch.advance(1_000);
    await keepReadyPull(hub, scratch.clock.now(), {
      prNumber: 7,
      headSha: "a".repeat(40),
      title: "Sensitive title ghp_superSecretToken // code snippet",
    });
    await pushOf(hub).flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.payload.kind).toBe("pr-ready");
    expect(sent[0]?.payload.title).toBe("Ready to merge");
    expect(sent[0]?.payload.path).toBe(`/#merge/${encodeURIComponent(PULL)}`);
    expect(sent[0]?.payload.readyCount).toBe(2);
    const text = JSON.stringify(sent[0]?.payload);
    expect(text).not.toContain("sample/widgets");
    expect(text).not.toContain("Sensitive title");
    expect(text).not.toContain("ghp_superSecretToken");

    scratch.advance(5_000);
    await keepReadyPull(hub, scratch.clock.now(), {
      prNumber: 7,
      headSha: "a".repeat(40),
    });
    await pushOf(hub).flush();
    expect(sent).toHaveLength(1);

    await hub.restart();
    // The first drain rebuilds the badge from existing open pulls.
    await pushOf(hub).flush();
    expect(
      pushOf(hub).store.countReadyPulls([WIDGETS.repoId], scratch.clock.now()),
    ).toBe(2);
    scratch.advance(5_000);
    await keepReadyPull(hub, scratch.clock.now(), {
      prNumber: 7,
      headSha: "a".repeat(40),
    });
    await pushOf(hub).flush();
    expect(sent).toHaveLength(1);

    scratch.advance(5_000);
    await keepReadyPull(hub, scratch.clock.now(), {
      prNumber: 7,
      headSha: "e".repeat(40),
    });
    await pushOf(hub).flush();
    expect(sent).toHaveLength(2);
    expect(sent[1]?.payload.kind).toBe("pr-ready");
  });

  test("re-checks viewer repository access, revocation, and logout right before send", async () => {
    using scratch = enrollmentScratch();
    const vapid = makeVapid(scratch.directory);
    const sent: { endpoint: string; payload: PushNotificationPayload }[] = [];
    const device = makeDevice();

    await using hub = await openWork(scratch, {
      push: {
        vapid,
        lookup: PUBLIC_DNS,
        coalesceMs: 10,
        sendRaw: async (req) => {
          sent.push({
            endpoint: req.pinned.url.href,
            payload: decryptPush(req.body, device),
          });
          return { status: 201, retryAfterHeader: null };
        },
      },
    });
    await hub.admin.allowViewer({
      ...terms,
      repositories: [WIDGETS.repoId, SECRETS.repoId],
    });
    const alice = await browser(hub, asAlice);
    await ask(
      hub,
      "feed",
      "/feed/push/subscribe",
      alice,
      frame("push.subscribe", {
        endpoint: "https://fcm.googleapis.com/alice/front",
        keys: device.keys,
        eventKinds: ["pr-ready"],
      }),
    );

    await hub.admin.allowViewer({ ...terms, repositories: [WIDGETS.repoId] });
    scratch.advance(1_000);
    await keepReadyPull(hub, scratch.clock.now(), {
      prNumber: 9,
      headSha: "9".repeat(40),
      repository: SECRETS,
    });
    await pushOf(hub).flush();
    expect(sent).toHaveLength(0);

    scratch.advance(1_000);
    await keepReadyPull(hub, scratch.clock.now(), {
      prNumber: 10,
      headSha: "8".repeat(40),
      repository: WIDGETS,
    });
    await pushOf(hub).flush();
    expect(sent).toHaveLength(1);

    const session = await signIn(hub);
    const authSub = await ask(
      hub,
      "auth",
      "/feed/push/subscribe",
      session.write,
      frame("push.subscribe", {
        endpoint: "https://fcm.googleapis.com/alice/session-phone",
        keys: device.keys,
        eventKinds: ["pr-ready"],
      }),
    );
    expect(authSub.status).toBe(200);
    expect(pushOf(hub).store.countForViewer("front:alice:40example.com")).toBe(
      2,
    );

    const logout = await ask(hub, "auth", "/auth/logout", session.write);
    expect(logout.status).toBe(200);
    expect(pushOf(hub).store.countForViewer("front:alice:40example.com")).toBe(
      1,
    );

    await hub.admin.revokeViewer({ viewer: ALICE, actor: "operator" });
    expect(pushOf(hub).store.countForViewer("front:alice:40example.com")).toBe(
      0,
    );

    await hub.admin.allowViewer({
      ...terms,
      viewer: BOB,
      repositories: [WIDGETS.repoId],
    });
    const bob = await browser(hub, asBob);
    await ask(
      hub,
      "feed",
      "/feed/push/subscribe",
      bob,
      frame("push.subscribe", {
        endpoint: "https://fcm.googleapis.com/bob/narrowed",
        keys: device.keys,
        eventKinds: ["pr-ready"],
      }),
    );
    expect(pushOf(hub).store.countForViewer("front:bob:40example.com")).toBe(1);
    await hub.admin.allowViewer({ ...terms, viewer: BOB, repositories: [] });
    expect(pushOf(hub).store.countForViewer("front:bob:40example.com")).toBe(0);

    // Dropping `work.read` capability while keeping repositories also stops delivery.
    await hub.admin.allowViewer({
      ...terms,
      viewer: BOB,
      repositories: [WIDGETS.repoId],
    });
    const bobCap = await browser(hub, asBob);
    await ask(
      hub,
      "feed",
      "/feed/push/subscribe",
      bobCap,
      frame("push.subscribe", {
        endpoint: "https://fcm.googleapis.com/bob/no-read-cap",
        keys: device.keys,
        eventKinds: ["pr-ready"],
      }),
    );
    await hub.admin.allowViewer({
      ...terms,
      viewer: BOB,
      repositories: [WIDGETS.repoId],
      capabilities: ["health.read"],
    });
    scratch.advance(1_000);
    await keepReadyPull(hub, scratch.clock.now(), {
      prNumber: 11,
      headSha: "7".repeat(40),
      repository: WIDGETS,
    });
    await pushOf(hub).flush();
    expect(pushOf(hub).store.countForViewer("front:bob:40example.com")).toBe(0);
    expect(sent).toHaveLength(1);
  });

  test("a device behind the front that nobody opens gets nothing after its term, and a visit starts the term again", async () => {
    using scratch = enrollmentScratch();
    const vapid = makeVapid(scratch.directory);
    const device = makeDevice();
    const endpoint = "https://fcm.googleapis.com/alice/phone";
    let sent = 0;
    await using hub = await openWork(scratch, {
      push: {
        vapid,
        lookup: PUBLIC_DNS,
        coalesceMs: 10,
        frontTermDays: 3,
        sendRaw: async () => {
          sent += 1;
          return { status: 201, retryAfterHeader: null };
        },
      },
    });
    await hub.admin.allowViewer(terms);
    const alice = await browser(hub, asAlice);
    const subscribe = await ask(
      hub,
      "feed",
      "/feed/push/subscribe",
      alice,
      frame("push.subscribe", {
        endpoint,
        keys: device.keys,
        eventKinds: ["pr-ready"],
      }),
    );
    expect(subscribe.status).toBe(200);
    let prNumber = 20;
    const readyPull = async () => {
      prNumber += 1;
      await keepReadyPull(hub, scratch.clock.now(), {
        prNumber,
        headSha: String(prNumber).repeat(20),
        repository: WIDGETS,
      });
      await pushOf(hub).flush();
    };
    const day = 24 * 3_600_000;
    scratch.advance(2 * day);
    const visited = await ask(
      hub,
      "feed",
      "/feed/push/config",
      alice,
      frame("push.config", { endpoint }),
    );
    expect(visited.payload).toMatchObject({
      termDays: 3,
      subscription: { eventKinds: ["pr-ready"] },
    });
    scratch.advance(2 * day);
    await readyPull();
    expect(sent).toBe(1);

    // From here the gateway lets nothing of this person through any more, and
    // the Hub, whose grant still holds, hears nothing of it.
    scratch.advance(day);
    await readyPull();
    expect(sent).toBe(1);
    expect(pushOf(hub).store.countForViewer("front:alice:40example.com")).toBe(
      0,
    );
  });

  const BURST_DECISIONS = 200;
  // 200 issues + 200 five-write escalated effects + Hub restarts.
  const BURST_TIMEOUT_MS = 30_000 + BURST_DECISIONS * 450;

  test(
    "200 parked decisions collapse into 1 summary notification, and no scan over all items happens per send",
    async () => {
      using scratch = enrollmentScratch();
      const vapid = makeVapid(scratch.directory);
      const sent: PushNotificationPayload[] = [];
      const device = makeDevice();

      await using hub = await openWork(scratch, {
        push: {
          vapid,
          lookup: PUBLIC_DNS,
          sendRaw: async (req) => {
            sent.push(decryptPush(req.body, device));
            return { status: 201, retryAfterHeader: null };
          },
        },
      });
      const host = await enrollSharedHost(scratch, hub);
      const sourceInput = await prepareSourceInput(hub);
      await hub.admin.allowViewer({ ...terms, fleetScope: "all" });

      for (let i = 1; i <= 200; i += 1) {
        await keepIssue(hub, `issue:${FORGE}:1001:${i}`, scratch.clock.now());
      }
      const alice = await browser(hub, asAlice);
      await ask(
        hub,
        "feed",
        "/feed/push/subscribe",
        alice,
        frame("push.subscribe", {
          endpoint: "https://fcm.googleapis.com/alice/burst",
          keys: device.keys,
          eventKinds: ["need-parked", "pr-ready"],
        }),
      );

      // Seed the delivery cursor, then stop the worker while writing the burst.
      // Its periodic retry sweep could otherwise drain a partially written batch.
      await pushOf(hub).flush();
      await pushOf(hub).stop();

      const { hostId, incarnation } = host.state.current();
      const journalState = {
        seq: 0,
        tipDigest: journalGenesis({
          instanceId: hub.pin.instanceId,
          hostId,
          incarnation,
        }),
      };
      for (let i = 1; i <= 200; i += 1) {
        await createEscalatedEffect(
          hub,
          host,
          `issue:${FORGE}:1001:${i}`,
          i,
          scratch.clock.now(),
          sourceInput,
          journalState,
        );
      }

      expect(sent).toHaveLength(0);
      await hub.restart();
      await pushOf(hub).flush();
      expect(sent).toHaveLength(1);
      expect(sent[0]?.kind).toBe("need-parked");
      expect(sent[0]?.title).toBe("200 decisions wait for you");
      expect(sent[0]?.path).toBe("/#inbox");

      await pushOf(hub).flush();
      expect(sent).toHaveLength(1);
      await hub.restart();
      await pushOf(hub).flush();
      expect(sent).toHaveLength(1);

      let openScans = 0;
      const lookedUp: string[] = [];
      const origOpen = hub.hub.openWorkItems;
      const origItem = hub.hub.workItem;
      (hub.hub as { openWorkItems: typeof origOpen }).openWorkItems = (
        ...args
      ) => {
        openScans += 1;
        return origOpen(...args);
      };
      (hub.hub as { workItem: typeof origItem }).workItem = (
        workId,
        ...rest
      ) => {
        lookedUp.push(workId);
        return origItem(workId, ...rest);
      };

      scratch.advance(2_000);
      await keepReadyPull(hub, scratch.clock.now(), {
        prNumber: 77,
        headSha: "f".repeat(40),
      });
      await pushOf(hub).flush();
      expect(openScans).toBe(0);
      // Only the single changed PR is ever looked up (ingest + revalidate + pre-write check).
      expect([...new Set(lookedUp)]).toEqual([`pull:${FORGE}:1001:77`]);
      expect(sent).toHaveLength(2);
      expect(sent[1]?.kind).toBe("pr-ready");
    },
    BURST_TIMEOUT_MS,
  );

  test("slow, 404, 410, 429, and 500 push services never delay Hub work and clean up terminal subscriptions", async () => {
    using scratch = enrollmentScratch();
    const vapid = makeVapid(scratch.directory);
    const device = makeDevice();
    let mode: "slow" | "410" | "404" | "429" | "500" | "201" = "slow";
    let sendCalls = 0;
    const slowStarted = Promise.withResolvers<void>();
    const releaseSlow = Promise.withResolvers<void>();

    await using hub = await openWork(scratch, {
      push: {
        vapid,
        lookup: PUBLIC_DNS,
        coalesceMs: 5,
        deadlineMs: 2_000,
        sendRaw: async ({ signal }) => {
          sendCalls += 1;
          if (mode === "slow") {
            slowStarted.resolve();
            await new Promise<void>((resolve) => {
              void releaseSlow.promise.then(resolve);
              signal.addEventListener("abort", () => resolve(), { once: true });
            });
            return { status: 201, retryAfterHeader: null };
          }
          if (mode === "201") return { status: 201, retryAfterHeader: null };
          if (mode === "410") return { status: 410, retryAfterHeader: null };
          if (mode === "404") return { status: 404, retryAfterHeader: null };
          if (mode === "429") return { status: 429, retryAfterHeader: "120" };
          return { status: 500, retryAfterHeader: null };
        },
      },
    });
    await hub.admin.allowViewer(terms);
    const alice = await browser(hub, asAlice);
    await ask(
      hub,
      "feed",
      "/feed/push/subscribe",
      alice,
      frame("push.subscribe", {
        endpoint: "https://fcm.googleapis.com/alice/slow-test",
        keys: device.keys,
        eventKinds: ["pr-ready"],
      }),
    );

    await keepReadyPull(hub, scratch.clock.now(), {
      prNumber: 50,
      headSha: "5".repeat(40),
    });
    await slowStarted.promise;
    const t0 = performance.now();
    const cfgWhileHung = await ask(
      hub,
      "feed",
      "/feed/push/config",
      alice,
      frame("push.config", {}),
    );
    const elapsedMs = performance.now() - t0;
    expect(cfgWhileHung.status).toBe(200);
    expect(elapsedMs).toBeLessThan(200);
    releaseSlow.resolve();
    await pushOf(hub).flush();

    mode = "410";
    scratch.advance(1_000);
    await keepReadyPull(hub, scratch.clock.now(), {
      prNumber: 51,
      headSha: "6".repeat(40),
    });
    await pushOf(hub).flush();
    expect(pushOf(hub).store.countForViewer("front:alice:40example.com")).toBe(
      0,
    );

    await ask(
      hub,
      "feed",
      "/feed/push/subscribe",
      alice,
      frame("push.subscribe", {
        endpoint: "https://fcm.googleapis.com/alice/gone-404",
        keys: device.keys,
        eventKinds: ["pr-ready"],
      }),
    );
    mode = "404";
    scratch.advance(1_000);
    await keepReadyPull(hub, scratch.clock.now(), {
      prNumber: 52,
      headSha: "7".repeat(40),
    });
    await pushOf(hub).flush();
    expect(pushOf(hub).store.countForViewer("front:alice:40example.com")).toBe(
      0,
    );

    await ask(
      hub,
      "feed",
      "/feed/push/subscribe",
      alice,
      frame("push.subscribe", {
        endpoint: "https://fcm.googleapis.com/alice/rate-429",
        keys: device.keys,
        eventKinds: ["pr-ready"],
      }),
    );
    mode = "429";
    scratch.advance(1_000);
    const rate429AtMs = scratch.clock.now();
    await keepReadyPull(hub, rate429AtMs, {
      prNumber: 53,
      headSha: "8".repeat(40),
    });
    await pushOf(hub).flush();
    const after429 = pushOf(hub)
      .store.listSubscriptions()
      .filter((s) => s.viewer === "front:alice:40example.com");
    expect(after429).toHaveLength(1);
    expect(after429[0]?.nextRetryAtMs).toBe(rate429AtMs + 120_000);

    // Proves zero sends happen before the Retry-After: 120 deadline.
    const callsAfter429 = sendCalls;
    scratch.advance(60_000);
    await pushOf(hub).flush();
    expect(sendCalls).toBe(callsAfter429);

    // Once past Retry-After, the expired PR #53 is dropped on revalidation,
    // and a fresh ready PR hitting a 500 server fault records failure without
    // delaying Hub work.
    mode = "500";
    scratch.advance(65_000);
    await pushOf(hub).flush();
    expect(sendCalls).toBe(callsAfter429);
    await keepReadyPull(hub, scratch.clock.now(), {
      prNumber: 54,
      headSha: "9".repeat(40),
    });
    await pushOf(hub).flush();
    expect(sendCalls).toBe(callsAfter429 + 1);
    const after500 = pushOf(hub)
      .store.listSubscriptions()
      .filter((s) => s.viewer === "front:alice:40example.com");
    expect(after500).toHaveLength(1);
    expect(after500[0]?.failureCount).toBe(1);
    const cfgAfter500 = await ask(
      hub,
      "feed",
      "/feed/push/config",
      alice,
      frame("push.config", {}),
    );
    expect(cfgAfter500.status).toBe(200);
  });

  test("delivers publication-waiting only to viewers who may see the host", async () => {
    using scratch = enrollmentScratch();
    const vapid = makeVapid(scratch.directory);
    const sent: { endpoint: string; payload: PushNotificationPayload }[] = [];
    const device = makeDevice();

    await using hub = await openWork(scratch, {
      push: {
        vapid,
        lookup: PUBLIC_DNS,
        coalesceMs: 10,
        sendRaw: async (req) => {
          sent.push({
            endpoint: req.pinned.url.href,
            payload: decryptPush(req.body, device),
          });
          return { status: 201, retryAfterHeader: null };
        },
      },
    });
    const host = await enrollSharedHost(scratch, hub);
    const sourceInput = await prepareSourceInput(hub);
    const { hostId, incarnation: boot, grantRevision } = host.state.current();
    await hub.admin.allowViewer({ ...terms, fleetScope: "all" });
    await hub.admin.allowViewer({ ...terms, viewer: BOB, fleetScope: "none" });
    await keepIssue(hub, ISSUE, scratch.clock.now());

    const alice = await browser(hub, asAlice);
    const bob = await browser(hub, asBob);
    await ask(
      hub,
      "feed",
      "/feed/push/subscribe",
      alice,
      frame("push.subscribe", {
        endpoint: "https://fcm.googleapis.com/alice/pub",
        keys: device.keys,
        eventKinds: ["publication-waiting"],
      }),
    );
    await ask(
      hub,
      "feed",
      "/feed/push/subscribe",
      bob,
      frame("push.subscribe", {
        endpoint: "https://fcm.googleapis.com/bob/pub",
        keys: device.keys,
        eventKinds: ["publication-waiting"],
      }),
    );

    const nowMs = scratch.clock.now();
    const offered = await hub.hub.recordWorkOffer({
      hostId,
      boot,
      grantRevision,
      workId: ISSUE,
      offerId: "off-pub",
      target: ISSUE,
      evidenceRevision: 1,
      evaluation: 1,
      remaining: 3,
      expiresAtMs: nowMs + 600_000,
      targets: [branch, assignment],
      inputs: [sourceInput],
    });
    expect(offered.ok).toBe(true);
    const claimed = await hub.hub.claimWork({
      id: "c-pub",
      idempotencyKey: "claim-pub",
      hostId,
      boot,
      authorityGeneration: 1,
      grantRevision,
      workId: ISSUE,
      offerId: "off-pub",
      leaseId: "lease-pub",
      expiresAtMs: nowMs + 600_000,
      expectedEvidenceRevision: 1,
      evaluationGeneration: 1,
      nowMs,
    });
    expect(claimed.ok).toBe(true);
    const recorded = await hub.hub.recordWorkResult({
      id: "r-pub",
      idempotencyKey: "res-pub",
      hostId,
      authorityGeneration: 1,
      nowMs,
      result: {
        workId: ISSUE,
        attempt: 1,
        leaseId: "lease-pub",
        idempotencyKey: "res-pub",
        evidenceRevision: 1,
        resultKind: "proposal",
        outcome: "proposed",
        patchDigest: `sha256:${"c".repeat(64)}`,
        approvalId: "a".repeat(24),
        completedAtMs: nowMs,
      },
    });
    expect(recorded.ok).toBe(true);

    await pushOf(hub).flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.endpoint).toBe("https://fcm.googleapis.com/alice/pub");
    expect(sent[0]?.payload.kind).toBe("publication-waiting");
    expect(sent[0]?.payload.title).toBe("Result waits for approval");
  });
});
