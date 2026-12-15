import { expect, test } from "bun:test";
import {
  createDecipheriv,
  createHash,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  randomBytes,
  verify,
} from "node:crypto";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { currentMs } from "../../../shared/time.ts";
import {
  DAY_MS,
  KEY_HEADER,
  NONCE_HEADER,
  REPORT_BYTES,
  SIGNATURE_HEADER,
  signedBody,
} from "../../core/host-wire.ts";
import { hubVersion } from "../../host/version.ts";
import { DATABASE_FILE } from "../backup.ts";
import { type RunningHub, startHub } from "../serve.ts";
import { parseHubSettings } from "../settings.ts";
import { openHubSqlite } from "../sqlite.ts";

const jig = resolve(import.meta.dir, "../../../jig.ts");
const version = hubVersion();
const scope = { repositories: ["acme/widgets"], queues: ["dispatch"] };
const user = userInfo();

async function fixture(settingsUser = user.username, operatorUser?: string) {
  const root = mkdtempSync(join(tmpdir(), "jig-hub-enrollment-"));
  const file = join(root, "settings.yaml");
  const database = join(root, "data");
  const contents = `user: ${settingsUser}\ndatabase: ${database}\nhost:\n  listen: [127.0.0.1:0]\nwebhooks:\n  listen: 127.0.0.1:0\nfeed:\n  socket: ${join(root, "feed.sock")}\n`;
  writeFileSync(file, contents, { mode: 0o600 });
  const settings = parseHubSettings(contents, file);
  if (!settings.ok) throw new Error(settings.failure.reason);
  let stop = new AbortController();
  let hub: RunningHub;
  const start = async () => {
    stop = new AbortController();
    const started = await startHub({
      settings: settings.value,
      identity: user,
      stop: stop.signal,
      jobs: {
        module: new URL("./slow-jobs.ts", import.meta.url).href,
        names: [],
      },
    });
    if (!started.ok) throw new Error(started.failure.reason);
    hub = started.value;
  };
  await start();
  return {
    database,
    start,
    address(name: "host" | "webhook") {
      const listener = hub.listeners.find((listener) => listener.name === name);
      if (!listener) throw new Error(`${name} listener is absent`);
      return listener.address;
    },
    operator(action: string, ...args: string[]) {
      const env = { ...process.env };
      delete env.USER;
      if (operatorUser !== undefined) env.USER = operatorUser;
      return Bun.spawnSync(
        [process.execPath, jig, "hub", action, "--settings", file, ...args],
        {
          env,
          stdout: "pipe",
          stderr: "pipe",
        },
      );
    },
    async stop() {
      stop.abort();
      await hub.stopped;
    },
    async close() {
      stop.abort();
      await hub.stopped;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test.skipIf(process.platform === "win32" || user.uid === 0)(
  "hub status and approve refuse a different account even when USER names it",
  async () => {
    const hub = await fixture("root", "root");
    try {
      for (const result of [
        hub.operator("status"),
        hub.operator("approve", "unused-code", "--deny"),
      ]) {
        expectSpawnExit(result, 1);
        expect(result.stderr.toString()).toContain(
          "this command runs as the configured hub user (root)",
        );
      }
    } finally {
      await hub.close();
    }
  },
);

async function call<T>(
  address: string,
  name: string,
  body: unknown,
  credential?: string,
) {
  const nonce = randomBytes(24).toString("base64url");
  const reply = await fetch(`${address}/v1/${name}`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: {
      [NONCE_HEADER]: nonce,
      "content-type": "application/json",
      ...(credential ? { authorization: `Bearer ${credential}` } : {}),
    },
  });
  const text = await reply.text();
  const pub = reply.headers.get(KEY_HEADER);
  const sig = reply.headers.get(SIGNATURE_HEADER);
  if (!pub || !sig)
    throw new Error(`${name} response is unsigned: ${reply.status} ${text}`);
  const keyBytes = Buffer.from(pub, "base64url");
  const key = createPublicKey({ key: keyBytes, type: "spki", format: "der" });
  const signature = Buffer.from(sig, "base64url");
  expect(
    verify(
      null,
      Buffer.from(signedBody(nonce, reply.status, text)),
      key,
      signature,
    ),
  ).toBe(true);
  expect(
    verify(
      null,
      Buffer.from(signedBody(`${nonce}x`, reply.status, text)),
      key,
      signature,
    ),
  ).toBe(false);
  return {
    status: reply.status,
    fingerprint: createHash("sha256").update(keyBytes).digest("hex"),
    body: JSON.parse(text) as T,
  };
}

function joiningKey() {
  const keys = generateKeyPairSync("x25519");
  const publicKey = keys.publicKey
    .export({ type: "spki", format: "der" })
    .toString("base64url");
  const request = {
    ...scope,
    ...version,
    publicKey,
    name: "sample-host",
    user: "sample-user",
    machineId: "sample-machine",
  };
  return { request, keys };
}

async function begin(
  address: string,
  request: ReturnType<typeof joiningKey>["request"],
) {
  const opened = await call<{
    code: string;
    pollToken: string;
    fingerprint: string;
    expiresAt: number;
  }>(address, "join", request);
  expect(opened.status).toBe(200);
  expect(opened.body.fingerprint).toBe(opened.fingerprint);
  expect(opened.body.code).toMatch(/^[A-Z2-9]{8}$/);
  return opened.body;
}

function contents(
  credentialReply: { ephemeralKey: string; iv: string; encrypted: string },
  keys: ReturnType<typeof joiningKey>["keys"],
) {
  const publicKey = createPublicKey({
    key: Buffer.from(credentialReply.ephemeralKey, "base64url"),
    format: "der",
    type: "spki",
  });
  const digest = createHash("sha256")
    .update(diffieHellman({ publicKey, privateKey: keys.privateKey }))
    .digest();
  const encrypted = Buffer.from(credentialReply.encrypted, "base64url");
  const cipher = createDecipheriv(
    "aes-256-gcm",
    digest,
    Buffer.from(credentialReply.iv, "base64url"),
  );
  cipher.setAuthTag(encrypted.subarray(-16));
  return JSON.parse(
    Buffer.concat([
      cipher.update(encrypted.subarray(0, -16)),
      cipher.final(),
    ]).toString(),
  ) as {
    host: string;
    credential: string;
    watchCredential: string;
    expiresAt: number;
  };
}

const hello = {
  ...version,
  incarnation: "test-incarnation",
  repositories: ["acme/widgets", "other/hidden"],
  queues: ["dispatch", "not-approved"],
  capabilities: ["report-v1"],
};

test("a host enrolls by pinned identity, reports in scope, and backfills after enrollment restore", async () => {
  const hub = await fixture();
  try {
    let host = hub.address("host");
    const { request, keys } = joiningKey();
    expect(
      (await call(host, "report", { body: "x".repeat(REPORT_BYTES) })).status,
    ).toBe(413);
    const wrongListener = await fetch(`${hub.address("webhook")}/v1/join`, {
      method: "POST",
      body: JSON.stringify(request),
    });
    expect(wrongListener.status).toBe(404);
    const joined = await begin(host, request);
    const pending = await call<{ grant: null }>(host, "join-status", {
      pollToken: joined.pollToken,
    });
    expect(pending.body.grant).toBeNull();
    expectSpawnExit(
      hub.operator("approve", joined.code, "--fingerprint", joined.fingerprint),
      0,
    );
    const approved = await call<{ grant: string }>(host, "join-status", {
      pollToken: joined.pollToken,
    });
    expect(typeof approved.body.grant).toBe("string");
    const redeem = { grant: approved.body.grant, publicKey: request.publicKey };
    expect(
      (
        await call(host, "join-redeem", {
          ...redeem,
          publicKey: joiningKey().request.publicKey,
        })
      ).status,
    ).toBe(403);
    const tokens = await call<{
      ephemeralKey: string;
      iv: string;
      encrypted: string;
    }>(host, "join-redeem", redeem);
    expect(tokens.status).toBe(200);
    expect((await call(host, "join-redeem", redeem)).status).toBe(403);
    const {
      credential,
      watchCredential,
      host: id,
    } = contents(tokens.body, keys);
    const status = hub.operator("status", "--json");
    expectSpawnExit(status, 0);
    expect(JSON.parse(status.stdout.toString())).toMatchObject({
      fingerprint: joined.fingerprint,
      hosts: [{ host: id, scope }],
    });
    expect((await call(host, "hello", hello, watchCredential)).status).toBe(
      401,
    );
    expect(
      (
        await call(
          host,
          "hello",
          { ...hello, releaseAt: version.releaseAt + 61 * DAY_MS },
          credential,
        )
      ).status,
    ).toBe(409);
    expect((await call(host, "hello", hello, credential)).body).toMatchObject({
      ...scope,
      host: id,
      knownIncarnation: false,
      acknowledgement: 0,
      capabilities: [
        "report-v1",
        "report-drive-polls-v1",
        "report-line-parts-v1",
        "claims-v1",
        "owner-leases-v1",
        "budget-counts-v1",
        "read-v1",
        "changes-v1",
      ],
      // The one enrolled host shares each budget with no other.
      budgets: {
        forge: { hosts: 1, scopes: [{ scope: "acme", hosts: 1 }] },
        tracker: { hosts: 1, scopes: [{ scope: "DISPATCH", hosts: 1 }] },
      },
    });
    // The watch credential reaches the change feed, signed like every answer.
    const watched = await call<{ cursor: string; resync: { code: string } }>(
      host,
      "changes",
      { scope: true },
      watchCredential,
    );
    expect(watched.status).toBe(200);
    expect(watched.body.resync.code).toBe("first-call");
    expect(typeof watched.body.cursor).toBe("string");
    const worldRead = {
      targets: [{ kind: "pull", repository: "acme/widgets", pull: 1 }],
      notOlderThan: 0,
    };
    // The watch credential reads pull requests too, and nothing else.
    for (const bearer of [watchCredential, credential])
      expect((await call(host, "read", worldRead, bearer)).body).toEqual({
        targets: [null],
        failures: [{ index: 0, code: "unauthorized" }],
      });
    expect(
      (
        await call(
          host,
          "read",
          {
            ...worldRead,
            targets: [{ kind: "repo", repository: "acme/widgets" }],
          },
          watchCredential,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await call(
          host,
          "read",
          {
            ...worldRead,
            targets: [{ kind: "repo", repository: "other/hidden" }],
          },
          credential,
        )
      ).status,
    ).toBe(403);
    const row = {
      repository: "acme/widgets",
      kind: "line",
      key: "row",
      revision: 3,
      generation: 1,
      body: { state: "open" },
    };
    const report = (records: Record<string, unknown>[]) => ({
      incarnation: hello.incarnation,
      records,
    });
    expect(
      (
        await call(
          host,
          "report",
          report([{ ...row, repository: "other/hidden" }]),
          credential,
        )
      ).status,
    ).toBe(403);
    const writer = openHubSqlite(join(hub.database, DATABASE_FILE));
    if (!writer.ok) throw new Error(writer.failure.reason);
    writer.value.client.run("BEGIN IMMEDIATE");
    try {
      const refused = await call(host, "report", report([row]), credential);
      expect(refused.status).toBe(409);
      expect(refused.body).toEqual({
        error: {
          code: "report-busy",
          reason: expect.any(String),
          retryMs: expect.any(Number),
        },
      });
    } finally {
      writer.value.client.run("ROLLBACK");
      writer.value.close();
    }
    expect(
      (await call(host, "report", report([row]), credential)).body,
    ).toEqual({ acknowledgement: 3 });
    expect(
      (await call(host, "report", report([row]), credential)).body,
    ).toEqual({ acknowledgement: 3 });
    expect(
      (
        await call(
          host,
          "report",
          report([
            { ...row, revision: 2 },
            { ...row, key: "new", revision: 4 },
          ]),
          credential,
        )
      ).status,
    ).toBe(409);
    expect((await call(host, "hello", hello, credential)).body).toMatchObject({
      knownIncarnation: true,
      acknowledgement: 3,
    });
    // A line manifest its parts do not complete is acknowledged and refused,
    // so the host stages the line again.
    const manifest = {
      ...row,
      kind: "line-part",
      key: "latest",
      generation: 4,
      revision: 5,
      body: { count: 1, digest: "0".repeat(64) },
    };
    expect(
      (await call(host, "report", report([manifest]), credential)).body,
    ).toEqual({
      acknowledgement: 5,
      refused: [
        {
          repository: "acme/widgets",
          generation: 4,
          reason: "incomplete-line",
        },
      ],
    });
    expectSpawnExit(hub.operator("backup"), 0);
    await hub.stop();
    const primary = join(hub.database, DATABASE_FILE);
    for (const suffix of ["", "-wal", "-shm"])
      rmSync(primary + suffix, { force: true });
    copyFileSync(join(hub.database, "enrollment-backup.sqlite"), primary);
    await hub.start();
    host = hub.address("host");
    const restored = await call(host, "hello", hello, credential);
    expect(restored.fingerprint).toBe(joined.fingerprint);
    expect(restored.body).toMatchObject({
      knownIncarnation: false,
      acknowledgement: 0,
    });
    expect(
      (await call(host, "report", report([row]), credential)).body,
    ).toEqual({ acknowledgement: 3 });
    const db = openHubSqlite(primary);
    if (!db.ok) throw new Error(db.failure.reason);
    try {
      db.value.client
        .query("UPDATE hub_enrollments SET expires_at = ? WHERE host = ?")
        .run(currentMs() + DAY_MS, id);
    } finally {
      db.value.close();
    }
    const first = await call<{ credential: string }>(
      host,
      "hello",
      hello,
      credential,
    );
    const retried = await call<{ credential: string }>(
      host,
      "hello",
      hello,
      credential,
    );
    expect(first.body.credential).not.toBe(credential);
    expect(retried.body.credential).toBe(first.body.credential);
    expect(
      (await call(host, "hello", hello, first.body.credential)).status,
    ).toBe(200);
    expect((await call(host, "hello", hello, credential)).status).toBe(401);
    const revoked = hub.operator("revoke", id);
    expectSpawnExit(revoked, 0);
    expect(revoked.stdout.toString()).toContain("does not stop its dispatcher");
    expect(
      (await call(host, "hello", hello, first.body.credential)).status,
    ).toBe(401);
  } finally {
    await hub.close();
  }
}, 15_000);

test("join codes expire, five refused approvals void a code, and address limits include invalid requests", async () => {
  const hub = await fixture();
  try {
    const host = hub.address("host");
    const { request } = joiningKey();
    const pending = await begin(host, request);
    for (let attempt = 0; attempt < 5; attempt++)
      expectSpawnExit(
        hub.operator("approve", pending.code, "--fingerprint", "wrong"),
        1,
      );
    expectSpawnExit(
      hub.operator(
        "approve",
        pending.code,
        "--fingerprint",
        pending.fingerprint,
      ),
      1,
    );
    expect(
      (await call(host, "join-status", { pollToken: pending.pollToken }))
        .status,
    ).toBe(404);
    const denied = await begin(host, request);
    expectSpawnExit(hub.operator("approve", denied.code, "--deny"), 0);
    expect(
      (await call(host, "join-status", { pollToken: denied.pollToken })).status,
    ).toBe(404);
    expectSpawnExit(
      hub.operator("approve", denied.code, "--fingerprint", denied.fingerprint),
      1,
    );
    const expired = await begin(host, request);
    const db = openHubSqlite(join(hub.database, DATABASE_FILE));
    if (!db.ok) throw new Error(db.failure.reason);
    try {
      db.value.client
        .query("UPDATE hub_joins SET expires_at = ? WHERE code = ?")
        .run(currentMs() - 1, expired.code);
    } finally {
      db.value.close();
    }
    expectSpawnExit(
      hub.operator(
        "approve",
        expired.code,
        "--fingerprint",
        expired.fingerprint,
      ),
      1,
    );
    expect(
      (await call(host, "join-status", { pollToken: expired.pollToken }))
        .status,
    ).toBe(404);
    for (let attempt = 0; attempt < 7; attempt++)
      expect((await call(host, "join", {})).status).toBe(400);
    expect((await call(host, "join", request)).status).toBe(429);
  } finally {
    await hub.close();
  }
}, 15_000);
