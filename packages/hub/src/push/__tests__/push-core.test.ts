import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { strict as assert } from "node:assert";
import {
  createDecipheriv,
  createECDH,
  createPublicKey,
  hkdfSync,
  verify,
} from "node:crypto";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isSafePushTargetPath,
  MAX_PUSH_DEVICES_PER_VIEWER,
  parsePushNotificationPayload,
} from "@jig/protocol/web-push";
import { createSystemClock } from "../../adapters/system-clock.ts";
import { encryptWebPush, validatePushKeys } from "../crypto.ts";
import {
  isBlockedIp,
  parsePushEndpoint,
  resolveAndPinPushEndpoint,
} from "../egress.ts";
import {
  buildPushPayload,
  inspectChangedWork,
  type PushCandidateEvent,
} from "../events.ts";
import { PushStore, subscriptionLapsed } from "../store.ts";
import { createPushTransport } from "../transport.ts";
import {
  initVapidKeyFile,
  loadOptionalVapidKey,
  signVapidAuthorization,
  vapidKeyPath,
} from "../vapid.ts";

const dirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-push-core-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function generateClientKeys() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const uaPublic = ecdh.getPublicKey();
  const authSecret = Buffer.alloc(16, 0xab);
  return {
    ecdh,
    uaPublic,
    authSecret,
    p256dh: uaPublic.toString("base64url"),
    auth: authSecret.toString("base64url"),
  };
}

/** Independent RFC 8291 + RFC 8188 (`aes128gcm`) decryptor for test verification. */
function decryptWebPush(
  encrypted: Buffer,
  client: ReturnType<typeof generateClientKeys>,
): Buffer {
  const salt = encrypted.subarray(0, 16);
  const idLen = encrypted.readUInt8(20);
  const asPublic = encrypted.subarray(21, 21 + idLen);
  const body = encrypted.subarray(21 + idLen);
  const ciphertext = body.subarray(0, body.length - 16);
  const tag = body.subarray(body.length - 16);

  const shared = client.ecdh.computeSecret(asPublic);
  const keyInfo = Buffer.concat([
    Buffer.from("WebPush: info\0", "ascii"),
    client.uaPublic,
    asPublic,
  ]);
  const ikm = Buffer.from(
    hkdfSync("sha256", shared, client.authSecret, keyInfo, 32),
  );
  const cek = Buffer.from(
    hkdfSync(
      "sha256",
      ikm,
      salt,
      Buffer.from("Content-Encoding: aes128gcm\0", "ascii"),
      16,
    ),
  );
  const nonce = Buffer.from(
    hkdfSync(
      "sha256",
      ikm,
      salt,
      Buffer.from("Content-Encoding: nonce\0", "ascii"),
      12,
    ),
  );
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(tag);
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end -= 1;
  expect(padded[end]).toBe(0x02);
  return padded.subarray(0, end);
}

/** Independent self-signed TLS cert generator via openssl for real local HTTPS tests. */
function generateSelfSignedTls(dir: string, cn: string) {
  const keyPath = join(dir, "server.key");
  const certPath = join(dir, "server.crt");
  const proc = Bun.spawnSync(
    [
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      `/CN=${cn}`,
      "-addext",
      `subjectAltName=DNS:${cn},IP:127.0.0.1`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (proc.exitCode !== 0) {
    throw new Error(`openssl failed: ${proc.stderr.toString()}`);
  }
  return {
    key: readFileSync(keyPath),
    cert: readFileSync(certPath),
  };
}

describe("VAPID key management and RFC 8292 signing", () => {
  test("creates mode-0600 P-256 key beside signing key, is idempotent, and refuses loose permissions", () => {
    const dir = makeTempDir();
    const signingKey = join(dir, "hub-signing-key");
    writeFileSync(signingKey, "placeholder", { mode: 0o600 });

    expect(loadOptionalVapidKey(signingKey)).toBeUndefined();

    const created = initVapidKeyFile(signingKey);
    expect(created.created).toBe(true);
    expect(created.path).toBe(vapidKeyPath(signingKey));
    expect(created.publicKey.length).toBe(87);
    expect(statSync(created.path).mode & 0o777).toBe(0o600);

    // Calling again keeps the existing key without overwriting.
    const second = initVapidKeyFile(signingKey);
    expect(second.created).toBe(false);
    expect(second.publicKey).toBe(created.publicKey);

    const loaded = loadOptionalVapidKey(signingKey);
    assert(loaded);
    expect(loaded.publicKey).toBe(created.publicKey);

    // Verify RFC 8292 ES256 JWT signature independently.
    const nowMs = 1_766_300_000_000;
    const auth = signVapidAuthorization(
      loaded,
      "https://push.example.test",
      "https://relay.example.test",
      nowMs,
    );
    const match =
      /^vapid t=([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+), k=([A-Za-z0-9_-]+)$/.exec(
        auth,
      );
    assert(match);
    const [, signingInput = "", sigB64 = "", keyB64 = ""] = match;
    expect(keyB64).toBe(created.publicKey);
    const claims = JSON.parse(
      Buffer.from(signingInput.split(".")[1] ?? "", "base64url").toString(
        "utf8",
      ),
    );
    expect(claims.aud).toBe("https://push.example.test");
    expect(claims.sub).toBe("https://relay.example.test");
    expect(claims.exp).toBe(Math.floor(nowMs / 1000) + 12 * 3600);

    const rawPub = Buffer.from(keyB64, "base64url");
    expect(rawPub.length).toBe(65);
    expect(rawPub[0]).toBe(0x04);
    const pubKeyObj = createPublicKey({
      key: {
        kty: "EC",
        crv: "P-256",
        x: rawPub.subarray(1, 33).toString("base64url"),
        y: rawPub.subarray(33, 65).toString("base64url"),
      },
      format: "jwk",
    });
    const verified = verify(
      "sha256",
      Buffer.from(signingInput, "utf8"),
      { key: pubKeyObj, dsaEncoding: "ieee-p1363" },
      Buffer.from(sigB64, "base64url"),
    );
    expect(verified).toBe(true);

    // Loose permissions (0644) must refuse startup.
    chmodSync(created.path, 0o644);
    expect(() => loadOptionalVapidKey(signingKey)).toThrow();
  });
});

describe("RFC 8291 aes128gcm encryption", () => {
  test("encrypts payload decryptable by an independent RFC 8291 client and rejects bad subscriber keys", () => {
    const client = generateClientKeys();
    const validated = validatePushKeys({
      p256dh: client.p256dh,
      auth: client.auth,
    });
    assert(validated);

    const plaintext = JSON.stringify({
      v: 1,
      kind: "pr-ready",
      title: "Ready to merge",
      body: "A pull request is ready to merge in Relay.",
      tag: "abcdef0123456789",
      path: "/#merge/pull%3Agithub.com%3A1%3A42",
      readyCount: 2,
    });
    const encrypted = encryptWebPush(
      new TextEncoder().encode(plaintext),
      validated,
    );
    const decrypted = decryptWebPush(encrypted, client).toString("utf8");
    expect(decrypted).toBe(plaintext);

    // Invalid keys rejected.
    expect(
      validatePushKeys({
        p256dh: Buffer.alloc(65, 0x00).toString("base64url"),
        auth: client.auth,
      }),
    ).toBeUndefined();
    expect(
      validatePushKeys({
        p256dh: client.p256dh,
        auth: Buffer.alloc(8, 0x01).toString("base64url"),
      }),
    ).toBeUndefined();
  });
});

describe("egress policy, DNS pinning, and redirect rejection", () => {
  test("rejects non-HTTPS, credentials, non-443 ports, localhost, private, loopback, link-local, Tailscale/CGNAT and metadata addresses", () => {
    const badIps = [
      "0.0.0.0",
      "10.0.0.1",
      "100.64.0.1",
      "100.127.255.254",
      "127.0.0.1",
      "127.0.0.53",
      "169.254.169.254",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.1.1",
      "224.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "::ffff:127.0.0.1",
      "::127.0.0.1",
      "::a9fe:a9fe",
      "::ffff:169.254.169.254",
      "::ffff:10.0.0.1",
      "64:ff9b::10.0.0.1",
      "fc00::1",
      "fd7a:115c:a1e0::1",
      "fe80::1",
      "ff02::1",
      "2002:7f00:0001::1",
    ];
    for (const ip of badIps) {
      expect(isBlockedIp(ip)).toBe(true);
    }
    expect(isBlockedIp("198.51.100.42")).toBe(false);
    expect(isBlockedIp("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);

    const badUrls = [
      "http://fcm.googleapis.com/send",
      "https://user:pass@fcm.googleapis.com/send",
      "https://fcm.googleapis.com:8443/send",
      "https://localhost/send",
      "https://sub.localhost/send",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://127.0.0.1/send",
      "https://169.254.169.254/latest/meta-data/",
      "https://10.0.0.5/send",
      "https://100.64.0.10/send",
      "https://[::1]/send",
      "https://[fd00::1]/send",
      "https://198.51.100.42/send",
      "https://evil.example.com/ssrf",
      "https://fcm.googleapis.com/send\r\nX-Injected: 1",
    ];
    for (const url of badUrls) {
      expect(parsePushEndpoint(url)).toBeUndefined();
    }
    expect(
      parsePushEndpoint("https://fcm.googleapis.com/fcm/send/abc123"),
    ).toBeDefined();
    expect(
      parsePushEndpoint("https://web.push.apple.com/QAbc123"),
    ).toBeDefined();
    expect(
      parsePushEndpoint("https://updates.push.services.mozilla.com/wpush/v2/x"),
    ).toBeDefined();
    // Operator-configured custom host allowlist works when explicitly supplied.
    expect(
      parsePushEndpoint("https://push.custom.example/sub/1", false, [
        "push.custom.example",
      ]),
    ).toBeDefined();
  });

  test("re-checks DNS right before send and blocks DNS rebinding to metadata/loopback/private IPs", async () => {
    let resolvedIp = "198.51.100.42";
    let sentCount = 0;
    const lookup = async () => [{ address: resolvedIp, family: 4 as const }];

    const okAtSubscribe = await resolveAndPinPushEndpoint(
      "https://fcm.googleapis.com/push/1",
      { lookup },
    );
    expect(okAtSubscribe.ok).toBe(true);

    const transport = createPushTransport({
      clock: createSystemClock(),
      recoveryEpoch: 1,
      instanceId: "inst-1",
      lookup,
      sendRaw: async () => {
        sentCount += 1;
        return { status: 201, retryAfterHeader: null };
      },
    });

    // DNS rebinds to AWS/GCP metadata address right before delivery.
    resolvedIp = "169.254.169.254";
    const blocked = await transport.send({
      endpoint: "https://fcm.googleapis.com/push/1",
      body: Buffer.from("cipher"),
      authorization: "vapid t=a.b.c, k=d",
    });
    expect(blocked).toEqual({ kind: "refused", reason: "blocked-ip" });
    expect(sentCount).toBe(0);

    // DNS returns one public IP and one loopback IP -> still blocked!
    const mixedTransport = createPushTransport({
      clock: createSystemClock(),
      recoveryEpoch: 1,
      instanceId: "inst-1",
      lookup: async () => [
        { address: "198.51.100.42", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ],
      sendRaw: async () => {
        sentCount += 1;
        return { status: 201, retryAfterHeader: null };
      },
    });
    const mixed = await mixedTransport.send({
      endpoint: "https://web.push.apple.com/push/1",
      body: Buffer.from("cipher"),
      authorization: "vapid t=a.b.c, k=d",
    });
    expect(mixed).toEqual({ kind: "refused", reason: "blocked-ip" });
    expect(sentCount).toBe(0);
  });

  test("delivers over real TLS with pinned IP and never follows HTTP redirects", async () => {
    const dir = makeTempDir();
    const tls = generateSelfSignedTls(dir, "push.local.test");
    const received: {
      path: string;
      auth: string | undefined;
      bytes: number;
    }[] = [];
    let redirectTargetHits = 0;

    const server = createHttpsServer(
      { key: tls.key, cert: tls.cert },
      (req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          const path = req.url ?? "";
          if (path === "/redirect") {
            res.writeHead(302, {
              Location: `https://push.local.test:${port}/secret-target`,
            });
            res.end();
            return;
          }
          if (path === "/secret-target") {
            redirectTargetHits += 1;
            res.writeHead(200);
            res.end();
            return;
          }
          received.push({
            path,
            auth: req.headers.authorization,
            bytes: Buffer.concat(chunks).byteLength,
          });
          res.writeHead(201);
          res.end();
        });
      },
    );
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    );
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const transport = createPushTransport({
        clock: createSystemClock(),
        recoveryEpoch: 1,
        instanceId: "inst-1",
        lookup: async () => [{ address: "127.0.0.1", family: 4 }],
        allowUnsafeLocalForTest: true,
        tlsCaForTest: tls.cert,
      });

      const delivered = await transport.send({
        endpoint: `https://push.local.test:${port}/ok`,
        body: Buffer.from("encrypted-bytes"),
        authorization: "vapid t=a.b.c, k=pub",
      });
      expect(delivered).toEqual({ kind: "delivered" });
      expect(received).toHaveLength(1);
      expect(received[0]?.auth).toBe("vapid t=a.b.c, k=pub");

      const redirected = await transport.send({
        endpoint: `https://push.local.test:${port}/redirect`,
        body: Buffer.from("encrypted-bytes"),
        authorization: "vapid t=a.b.c, k=pub",
      });
      expect(redirected).toEqual({
        kind: "refused",
        reason: "redirect-forbidden",
      });
      expect(redirectTargetHits).toBe(0);
    } finally {
      server.close();
    }
  });
});

describe("governed transport status handling and breaker isolation", () => {
  test("404 and 410 report gone without tripping the origin circuit breaker, while 500 trips it and pre-write abort writes zero bytes", async () => {
    let calls = 0;
    let nextStatus = 410;
    const transport = createPushTransport({
      clock: createSystemClock(),
      recoveryEpoch: 1,
      instanceId: "inst-1",
      lookup: async () => [{ address: "198.51.100.42", family: 4 }],
      sendRaw: async () => {
        calls += 1;
        return {
          status: nextStatus,
          retryAfterHeader: nextStatus === 429 ? "120" : null,
        };
      },
    });

    // Pre-write authorization refusal aborts with zero outbound bytes.
    const aborted = await transport.send({
      endpoint: "https://fcm.googleapis.com/revoked",
      body: Buffer.from("x"),
      authorization: "vapid t=1, k=2",
      authorizeBeforeWrite: () => false,
    });
    expect(aborted).toEqual({ kind: "aborted" });
    expect(calls).toBe(0);

    // 410 -> gone, breaker stays closed.
    const gone410 = await transport.send({
      endpoint: "https://fcm.googleapis.com/dead1",
      body: Buffer.from("x"),
      authorization: "vapid t=1, k=2",
    });
    expect(gone410).toEqual({ kind: "gone" });

    // 404 -> gone, breaker stays closed.
    nextStatus = 404;
    const gone404 = await transport.send({
      endpoint: "https://fcm.googleapis.com/dead2",
      body: Buffer.from("x"),
      authorization: "vapid t=1, k=2",
    });
    expect(gone404).toEqual({ kind: "gone" });

    // 429 -> rate-limited with retryAtMs, breaker stays closed.
    nextStatus = 429;
    const limited = await transport.send({
      endpoint: "https://fcm.googleapis.com/busy",
      body: Buffer.from("x"),
      authorization: "vapid t=1, k=2",
    });
    expect(limited.kind).toBe("rate-limited");

    // Healthy device on same origin still delivers!
    nextStatus = 201;
    const ok = await transport.send({
      endpoint: "https://fcm.googleapis.com/alive",
      body: Buffer.from("x"),
      authorization: "vapid t=1, k=2",
    });
    expect(ok).toEqual({ kind: "delivered" });
    expect(calls).toBe(4);

    // 500 opens the circuit breaker for this origin so the next send is held locally (0 outbound requests).
    nextStatus = 500;
    const fail500 = await transport.send({
      endpoint: "https://fcm.googleapis.com/alive",
      body: Buffer.from("x"),
      authorization: "vapid t=1, k=2",
    });
    expect(fail500.kind).toBe("transient");
    expect(calls).toBe(5);

    const held = await transport.send({
      endpoint: "https://fcm.googleapis.com/alive",
      body: Buffer.from("x"),
      authorization: "vapid t=1, k=2",
    });
    expect(held.kind).toBe("held");
    expect(calls).toBe(5); // Breaker held without calling push service!

    // A deadline expiring after sendRaw has started yields explicit `uncertain`.
    const slowTransport = createPushTransport({
      clock: createSystemClock(),
      recoveryEpoch: 1,
      instanceId: "inst-1",
      deadlineMs: 25,
      lookup: async () => [{ address: "198.51.100.42", family: 4 }],
      sendRaw: async ({ signal }) =>
        await new Promise((resolve) => {
          const timer = setTimeout(
            () => resolve({ status: 201, retryAfterHeader: null }),
            500,
          );
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
            },
            { once: true },
          );
        }),
    });
    const uncertain = await slowTransport.send({
      endpoint: "https://fcm.googleapis.com/slow-post",
      body: Buffer.from("x"),
      authorization: "vapid t=1, k=2",
    });
    expect(uncertain.kind).toBe("uncertain");
  });
});

describe("PushStore cap, viewer isolation, and lock-screen payload privacy", () => {
  test("enforces 10-device cap per viewer and strict viewer ownership", () => {
    const dir = makeTempDir();
    const storePath = join(dir, "hub.sqlite.push");
    using store = new PushStore(storePath, "inst-1");
    expect(statSync(storePath).mode & 0o777).toBe(0o600);

    const client = generateClientKeys();
    for (let i = 0; i < MAX_PUSH_DEVICES_PER_VIEWER; i += 1) {
      const res = store.upsertSubscription({
        viewer: "front:alice",
        sessionHash: null,
        grantRevision: 1,
        endpoint: `https://push.example.com/d/${i}`,
        p256dh: client.p256dh,
        authSecret: client.auth,
        eventKinds: ["pr-ready"],
        nowMs: 1_000 + i,
        currentSerial: 5,
      });
      expect(res.ok).toBe(true);
    }

    // 11th distinct device is rejected.
    const eleventh = store.upsertSubscription({
      viewer: "front:alice",
      sessionHash: null,
      grantRevision: 1,
      endpoint: "https://push.example.com/d/10",
      p256dh: client.p256dh,
      authSecret: client.auth,
      eventKinds: ["pr-ready"],
      nowMs: 2_000,
      currentSerial: 5,
    });
    expect(eleventh).toEqual({ ok: false, code: "device-limit-reached" });

    // Re-subscribing an existing endpoint updates in place without consuming a slot.
    const updated = store.upsertSubscription({
      viewer: "front:alice",
      sessionHash: null,
      grantRevision: 2,
      endpoint: "https://push.example.com/d/0",
      p256dh: client.p256dh,
      authSecret: client.auth,
      eventKinds: ["pr-ready", "need-parked"],
      nowMs: 2_500,
      currentSerial: 6,
    });
    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect(updated.activeCount).toBe(10);
      // Bob cannot read or delete Alice's subscription.
      expect(
        store.findForViewerEndpoint(
          "front:bob",
          "https://push.example.com/d/0",
        ),
      ).toBeNull();
      const bobDeleteById = store.deleteForViewer("front:bob", {
        subscriptionId: updated.subscriptionId,
      });
      expect(bobDeleteById.removed).toBe(false);
      const bobDeleteByEndpoint = store.deleteForViewer("front:bob", {
        endpoint: "https://push.example.com/d/0",
      });
      expect(bobDeleteByEndpoint.removed).toBe(false);
      expect(store.countForViewer("front:alice")).toBe(10);
    }
  });

  test("queues a reviewer incident once after sending and reopening the store", () => {
    const path = join(makeTempDir(), "hub.sqlite.push");
    const client = generateClientKeys();
    function enqueue(store: PushStore, at: number) {
      const subscribed = store.upsertSubscription({
        viewer: "front:alice",
        sessionHash: null,
        grantRevision: 1,
        endpoint: "https://push.example.com/review",
        p256dh: client.p256dh,
        authSecret: client.auth,
        eventKinds: ["reviewer-silent"],
        nowMs: at,
        currentSerial: 5,
      });
      assert(subscribed.ok);
      const { subscriptionId } = subscribed;
      store.commitReviewerAlarm(
        "1001",
        1_000,
        () => [
          {
            subscriptionId,
            dedupKey: "reviewer-silent:1001:1000",
            workId: "reviewer:1001",
            repoId: "sample/widgets",
            kind: "reviewer-silent",
            path: "/#health",
            serial: 0,
            enqueuedAtMs: at,
          },
        ],
        at,
      );
      return subscriptionId;
    }
    {
      using store = new PushStore(path, "inst-1");
      const subscription = enqueue(store, 1_000);
      expect(
        store.listPendingForSubscription(subscription, 1_000),
      ).toHaveLength(1);
      store.deletePendingKeys(subscription, ["reviewer-silent:1001:1000"]);
    }
    using reopened = new PushStore(path, "inst-1");
    const subscription = enqueue(reopened, 2_000);
    expect(
      reopened.listPendingForSubscription(subscription, 2_000),
    ).toHaveLength(0);
  });

  const HOUR = 3_600_000;
  const TERM = 7 * 24 * HOUR;
  const ENDPOINT = "https://push.example.com/phone";
  const device = (
    viewer: string,
    client: ReturnType<typeof generateClientKeys>,
  ) => ({
    viewer,
    sessionHash: null as string | null,
    grantRevision: 1,
    endpoint: ENDPOINT,
    p256dh: client.p256dh,
    authSecret: client.auth,
    eventKinds: ["pr-ready"] as const,
    nowMs: 0,
    currentSerial: 5,
  });
  const visit = (viewer: string, nowMs: number, throughFront = true) => ({
    viewer,
    endpoint: ENDPOINT,
    throughFront,
    frontTermMs: TERM,
    nowMs,
  });
  const only = (store: PushStore) => {
    const [found] = store.listSubscriptions();
    assert(found);
    return found;
  };

  test("a visit through the front renews a device at most once an hour, and one after the term deletes it", () => {
    using store = new PushStore(":memory:", "inst-1");
    store.upsertSubscription(device("front:alice", generateClientKeys()));
    expect(store.visitDevice(visit("front:alice", HOUR - 1))).not.toBeNull();
    expect(only(store).renewedAtMs).toBe(0);
    // Not this person, and not through the front.
    expect(store.visitDevice(visit("front:bob", 2 * HOUR))).toBeNull();
    store.visitDevice(visit("front:alice", 2 * HOUR, false));
    expect(only(store).renewedAtMs).toBe(0);
    store.visitDevice(visit("front:alice", 2 * HOUR));
    expect(only(store)).toMatchObject({ renewedAtMs: 2 * HOUR, version: 1 });

    const end = 2 * HOUR + TERM;
    expect(subscriptionLapsed(only(store), TERM, end - 1)).toBe(false);
    expect(subscriptionLapsed(only(store), TERM, end)).toBe(true);
    // A Hub that trusts no front has no term to give.
    expect(subscriptionLapsed(only(store), 0, 2 * HOUR)).toBe(true);
    expect(store.visitDevice(visit("front:alice", end))).toBeNull();
    expect(store.listSubscriptions()).toEqual([]);
  });

  test("a clock set back neither stretches a term without bound nor blocks the next visit", () => {
    using store = new PushStore(":memory:", "inst-1");
    // Renewed while the clock ran 400 days ahead, then the clock is put right.
    store.upsertSubscription({
      ...device("front:alice", generateClientKeys()),
      nowMs: 400 * 24 * HOUR,
    });
    expect(subscriptionLapsed(only(store), TERM, TERM - 1)).toBe(true);
    // A visit after a smaller correction records the corrected time.
    using back = new PushStore(":memory:", "inst-1");
    back.upsertSubscription({
      ...device("front:alice", generateClientKeys()),
      nowMs: 3 * 24 * HOUR,
    });
    expect(back.visitDevice(visit("front:alice", HOUR))).not.toBeNull();
    expect(only(back).renewedAtMs).toBe(HOUR);
  });

  test("a browser session's device has no term, and a saved choice renews one that has", () => {
    using store = new PushStore(":memory:", "inst-1");
    const alice = device("front:alice", generateClientKeys());
    store.upsertSubscription({ ...alice, sessionHash: "s1" });
    expect(subscriptionLapsed(only(store), TERM, 10 * TERM)).toBe(false);
    let nowMs = HOUR;
    for (const next of [
      alice,
      alice,
      { ...alice, eventKinds: ["need-parked"] as const },
    ]) {
      nowMs += 1;
      store.upsertSubscription({ ...next, nowMs });
      expect(only(store).renewedAtMs).toBe(nowMs);
    }
  });

  test("another person who subscribes the same device ends the first one's notices, and only with its keys", () => {
    using store = new PushStore(":memory:", "inst-1");
    const client = generateClientKeys();
    store.upsertSubscription(device("front:alice", client));
    store.upsertSubscription(device("front:mallory", generateClientKeys()));
    expect(store.countForViewer("front:alice")).toBe(1);
    store.upsertSubscription(device("front:bob", client));
    expect(store.countForViewer("front:alice")).toBe(0);
    expect(store.countForViewer("front:bob")).toBe(1);
  });

  test("takes over the store of a Hub without the term, which still writes to it afterwards", () => {
    const path = join(makeTempDir(), "hub.sqlite.push");
    const insert = (db: Database, id: string) =>
      db.run(
        `INSERT INTO push_subscription(
           instance_id, viewer, subscription_id, version, session_hash, grant_revision,
           endpoint, p256dh, auth_secret, event_kinds, created_at_ms,
           subscribed_serial, last_delivered_at_ms, failure_count, next_retry_at_ms
         ) VALUES ('inst-1', 'front:alice', ?, 1, NULL, 1, ?, 'k', 'a', '["pr-ready"]', ?, 1, NULL, 0, NULL)`,
        [id, `https://push.example.com/${id}`, HOUR],
      );
    {
      using earlier = new Database(path);
      earlier.exec(`CREATE TABLE push_subscription (
        instance_id TEXT NOT NULL, viewer TEXT NOT NULL,
        subscription_id TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1,
        session_hash TEXT, grant_revision INTEGER NOT NULL,
        endpoint TEXT NOT NULL, p256dh TEXT NOT NULL, auth_secret TEXT NOT NULL,
        event_kinds TEXT NOT NULL, created_at_ms INTEGER NOT NULL,
        subscribed_serial INTEGER NOT NULL, last_delivered_at_ms INTEGER,
        failure_count INTEGER NOT NULL DEFAULT 0, next_retry_at_ms INTEGER,
        PRIMARY KEY(instance_id, viewer, subscription_id),
        UNIQUE(instance_id, subscription_id),
        UNIQUE(instance_id, viewer, endpoint))`);
      insert(earlier, "before");
    }
    {
      using store = new PushStore(path, "inst-1");
      expect(only(store).renewedAtMs).toBe(HOUR);
    }
    {
      using earlier = new Database(path);
      insert(earlier, "after");
    }
    using again = new PushStore(path, "inst-1");
    expect(again.listSubscriptions().map((sub) => sub.renewedAtMs)).toEqual([
      HOUR,
      HOUR,
    ]);
  });

  test("lock-screen payloads contain no repository name, secrets, code, or comments, and validate target paths strictly", () => {
    const event: PushCandidateEvent = {
      workId: "issue:github.com:999:7",
      kind: "need-parked",
      dedupKey: "need-parked:effect:res-1",
      repoId: "secret-org/classified-repo",
      path: "/#work/issue%3Agithub.com%3A999%3A7",
      serial: 12,
    };
    const single = buildPushPayload("inst-1", [event], 3);
    expect(single).toBeDefined();
    expect(parsePushNotificationPayload(single)).toEqual(single);
    const serialized = JSON.stringify(single);
    expect(serialized).not.toContain("secret-org");
    expect(serialized).not.toContain("classified-repo");
    expect(serialized).not.toContain("res-1");

    // 200 parked decisions collapse to 1 summary payload.
    const burst = Array.from({ length: 200 }, (_, i) => ({
      ...event,
      dedupKey: `need-parked:effect:res-${i}`,
    }));
    const summary = buildPushPayload("inst-1", burst, 0);
    expect(summary?.title).toBe("200 decisions wait for you");
    expect(summary?.path).toBe("/#inbox");
    expect(parsePushNotificationPayload(summary)).toEqual(summary);

    const oversizedBadge = buildPushPayload(
      "inst-1",
      [
        {
          workId: "pull:github.com:1:1",
          repoId: "acme/widgets",
          kind: "pr-ready",
          dedupKey: "pr-ready:pull:github.com:1:1:abc",
          path: "/#merge/pull%3Agithub.com%3A1%3A1",
          serial: 1,
        },
      ],
      100_001,
    );
    expect(oversizedBadge?.readyCount).toBeUndefined();
    expect(parsePushNotificationPayload(oversizedBadge)).toBeDefined();

    // Path validator rejects external origins, protocol-relative URLs, backslashes, and control chars.
    expect(isSafePushTargetPath("/#merge/pull%3Agithub.com%3A1%3A2")).toBe(
      true,
    );
    expect(isSafePushTargetPath("/")).toBe(true);
    for (const bad of [
      "",
      "https://evil.example/#work",
      "//evil.example/path",
      "/\\evil.example",
      "/#work\\evil",
      "javascript:alert(1)",
      "/#work\nInjected",
    ]) {
      expect(isSafePushTargetPath(bad)).toBe(false);
    }

    // followup-failed and merge-wish needs-person transitions are extracted cleanly.
    const inspected = inspectChangedWork({
      work: {
        workId: "pull:github.com:1001:42",
        open: false,
        changedAtMs: 1_000,
        controls: [],
        item: {
          partition: "repo:github.com:1001",
          item: "42",
          kind: "pull",
          repositoryId: "1001",
          state: "merged",
          evidenceRevision: 2,
          verification: "current",
          title: "Secret PR title",
          issueKey: null,
          workflow: null,
          priority: null,
          epicId: null,
          parentId: null,
          closedAtMs: 1_000,
          assignee: null,
          assigneeId: null,
          assignees: [],
          author: "alice",
          prNumber: 42,
          isDraft: false,
          commentCount: 0,
          unresolvedThreadCount: 0,
          mergeableState: null,
          ciStatus: null,
          additions: 1,
          deletions: 1,
          changedFiles: 1,
          headSha: "a".repeat(40),
          baseSha: "b".repeat(40),
          readinessExpiresAtMs: null,
          approval: null,
          labels: [],
          requestedReviewers: [],
          presence: {},
          historyCoverage: "complete",
          families: {},
        },
        attempt: {
          number: 3,
          hostId: "host-1",
          leaseExpiresAtMs: 2_000,
          terminal: "failed",
        },
        settled: {
          prNumber: 42,
          settlement: {
            outcome: "merged",
            mergeSha: "c".repeat(40),
          },
          followup: "person",
        },
      },
      repoId: "secret-org/classified-repo",
      serial: 15,
      nowMs: 1_100,
      escalatedReservations: [],
    });
    expect(inspected.events).toHaveLength(1);
    expect(inspected.events[0]?.kind).toBe("followup-failed");
    const followupPayload = buildPushPayload("inst-1", inspected.events, 0);
    expect(followupPayload?.title).toBe("Follow-up failed");
    expect(JSON.stringify(followupPayload)).not.toContain("secret-org");
    expect(JSON.stringify(followupPayload)).not.toContain("Secret PR title");
  });
});
