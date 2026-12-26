// The one coordinator over a PostgreSQL store: the same decisions leave the
// same log and rows as over SQLite, and a Hub that dies at any step of a
// decision comes back with what its log holds, and with nothing else.
import type {
  EffectConsumeRequest,
  JoinStartRequest,
  JoinStatusRequest,
} from "@jig/protocol/contract";
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { expectSpawnKilled } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { freshKeys } from "../../packages/dispatcher/src/enrollment/join.ts";
import {
  type AppendRecoveryEntry,
  EMPTY_RECOVERY_CHECKPOINT,
} from "../../packages/hub/src/recovery-log/port.ts";
import {
  openPostgresRecoveryCoordinator,
  openPostgresRecoveryLog,
} from "../../packages/hub/src/recovery-log/postgres.ts";
import { HUB_SCHEMA_VERSION, startHub } from "../../packages/hub/src/server.ts";
import { RequestRefusal } from "../../packages/hub/src/server/refusal.ts";
import type {
  HubHandlers,
  HubRequest,
} from "../../packages/hub/src/server/types.ts";
import * as storage from "../../packages/hub/src/storage/index.ts";
import { provisionPostgres } from "../../packages/hub/src/storage/postgres/connection.ts";
import { RECORDED_TABLES } from "../../packages/hub/src/storage/row-changes.ts";
import { keyFingerprint } from "../../packages/protocol/src/host-proof.ts";
import { accepted, grant, instance } from "../design/hub-storage-fixture.ts";
import {
  initial,
  open,
  recoveryFixture,
  reservationId,
  reserveLaunch,
  runner,
} from "../design/hub-storage-recovery-fixture.ts";
import { pull } from "../design/hub-storage-read-fixture.ts";
import { JOIN_POLL_TOKEN, MANIFEST_DIGEST, ORIGIN } from "./hub-server-data.ts";
import { sendRequest, signedRequest } from "./hub-server-wire.ts";
import { cutProxy } from "./postgres-cut-proxy.ts";
import { KILLS, NOW, openHub, second } from "./postgres-recovery-hub.ts";
import { disposableDatabase } from "./postgres-test-database.ts";
import { recoveryDatabase } from "./recovery-log/postgres-fixture.ts";

const address = process.env.JIG_HUB_POSTGRES_TEST_URL;

/** A provisioned database, an empty log, and a SQLite file beside it with the
 * same partitions. */
async function prepared() {
  const f = recoveryFixture();
  const database = await disposableDatabase(address ?? "", "storage", [], "C");
  const url = database.url.href;
  await provisionPostgres({ url, instance, timeoutMs: 5_000 });
  const heads = f.db.query("SELECT p,kind FROM partition_head").all() as {
    p: string;
    kind: string;
  }[];
  for (const { p, kind } of heads)
    await database.owner`INSERT INTO partition_head VALUES (${p},${kind},0,NULL,NULL) ON CONFLICT DO NOTHING`;
  // Its first six minutes are over, as in the SQLite file.
  await database.owner`UPDATE instance_root SET quarantine_until=1`;
  return {
    ...f,
    url,
    database,
    async [Symbol.asyncDispose]() {
      f[Symbol.dispose]();
      await database[Symbol.asyncDispose]();
    },
  };
}
type Prepared = Awaited<ReturnType<typeof prepared>>;

const openLite = async (
  f: Prepared,
  options: Partial<storage.HubRecoveryOptions> = {},
) => {
  const opened = await storage.recoverHubStorage(f.config, {
    log: f.anchor,
    coordinator: f.anchor,
    expectedFence: initial,
    reason: "reconcile",
    now: () => NOW,
    ...options,
  });
  if (!opened.ok) throw new Error(opened.code);
  return opened.value;
};

/** What a Hub keeps in both engines, as text that can be compared. */
const rowsOf = async (
  names: readonly string[],
  all: (table: string) => readonly object[] | Promise<readonly object[]>,
) => {
  const found: Record<string, string[]> = {};
  for (const table of names)
    found[table] = (await all(table))
      .map((row) =>
        JSON.stringify(
          Object.entries(row)
            // The row's number is this engine's own.
            .filter(([name]) => name !== "rowid")
            .map(([name, value]) => [name, value === null ? null : `${value}`])
            .sort(([a], [b]) => (`${a}` < `${b}` ? -1 : 1)),
        ),
      )
      .sort();
  return found;
};
const TABLES = [...RECORDED_TABLES, "database_origin", "stream_delta"];
const postgresRows = (f: Prepared, names: readonly string[] = TABLES) =>
  rowsOf(names, (table) => f.database.owner.unsafe(`SELECT * FROM ${table}`));
const sqliteRows = (f: Prepared, names: readonly string[] = TABLES) =>
  rowsOf(
    names,
    (table) => f.db.query(`SELECT * FROM ${table}`).all() as object[],
  );

const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g;
/** Receipts have random IDs. Give each one a number in the order they come. */
function numbered<Value>(value: Value): Value {
  const ids: string[] = [];
  const text = JSON.stringify(value).replaceAll(UUID, (id) => {
    if (!ids.includes(id)) ids.push(id);
    return `id ${ids.indexOf(id)}`;
  });
  return JSON.parse(text) as Value;
}

/** Note what a Hub appends to its log. */
function noted(f: Prepared) {
  const entries: { partition: string; payload: string }[] = [];
  const append = async (entry: AppendRecoveryEntry) => {
    const { partition, payload } = entry;
    entries.push({ partition, payload: new TextDecoder().decode(payload) });
    return f.anchor.append(entry);
  };
  return { entries, anchor: { ...f.anchor, append } };
}

/** Give the rest of the program its turn, as a Hub does between requests. */
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

const positionOf = (hub: Pick<storage.RecoveredHubStorage, "partitionHead">) =>
  hub.partitionHead("directory")?.sequence;

const hostKey = generateKeyPairSync("ed25519");

async function serve(
  authority: storage.RecoveredHubStorage,
  host: NonNullable<HubHandlers["host"]>,
) {
  const loopback = { hostname: "127.0.0.1", port: 0 };
  const packageDigest = "b".repeat(64);
  const result = await startHub({
    instanceId: initial.instanceId,
    recoveryEpoch: initial.recoveryEpoch,
    authority,
    signingKey: generateKeyPairSync("ed25519").privateKey,
    listeners: { host: loopback, webhooks: loopback, feed: loopback },
    relay: new Map(),
    startup: {
      packageDigest,
      expectedPackageDigest: packageDigest,
      expectedManifestDigest: MANIFEST_DIGEST,
      schemaVersion: HUB_SCHEMA_VERSION,
      recovery: {
        local: EMPTY_RECOVERY_CHECKPOINT,
        anchor: EMPTY_RECOVERY_CHECKPOINT,
        recoveryEpoch: initial.recoveryEpoch,
        quarantineEndsAtMs: null,
      },
    },
    auth: {
      enrollment: () => true,
      credential: () => ({
        instanceId: initial.instanceId,
        publicKey: hostKey.publicKey,
        incarnation: runner.boot,
        audience: "host",
        state: "active",
      }),
      recordNonce: () => "recorded",
    },
    handlers: { host },
  });
  if (!result.ok) throw new Error(result.failure.reason);
  return result.value;
}

/** Use a host route with one database decision before the reply is signed. */
const serveDecision = (authority: storage.RecoveredHubStorage) =>
  serve(authority, {
    async "join.status"({ message }) {
      const { id, payload } = message as JoinStatusRequest;
      const decision = await authority.recordDirectoryGrant(grant);
      if (!decision.ok) throw new RequestRefusal("recovery-paused");
      return {
        status: 200,
        message: {
          kind: "join.status",
          v: 1,
          id: "joined",
          replyTo: id,
          payload: {
            joinId: payload.joinId,
            challenge: payload.challenge,
            status: "pending",
            retryMs: 3_000,
          },
        },
      };
    },
  });

function isSigned({ headers }: Awaited<ReturnType<typeof sendRequest>>) {
  return headers.some(
    (value, i) => i % 2 === 0 && value.toLowerCase() === "x-jig-signature",
  );
}

const joinStatusRequest = {
  path: "/v1/join-status",
  body: JSON.stringify({
    kind: "join.status",
    v: 1,
    id: "join",
    payload: {
      joinId: "a".repeat(32),
      pollToken: JOIN_POLL_TOKEN,
      challenge: "c".repeat(43),
    },
  }),
};

for (const engine of ["SQLite", "PostgreSQL"] as const)
  test.skipIf(!address)(
    `a Hub on ${engine} reports recovery-paused when its recovery log is unavailable`,
    async () => {
      await using f = await prepared();
      const partitions = f.db.query("SELECT p FROM partition_head").all() as {
        p: string;
      }[];
      await using anchor = await recoveryDatabase(
        initial.instanceId,
        partitions.map(({ p }) => p),
      );
      await using proxy = await cutProxy(anchor.login("writer"));
      const log = anchor.use(
        openPostgresRecoveryLog(proxy.url, { timeoutMs: 2_000 }),
      );
      const coordinator = anchor.use(
        openPostgresRecoveryCoordinator(anchor.login("operator")),
      );
      const options = { log, coordinator, onFailure: () => undefined };
      using authority =
        engine === "SQLite"
          ? await openLite(f, options)
          : await openHub(f.url, f.anchor, options);
      const server = await serveDecision(authority);
      try {
        const send = () =>
          sendRequest(server.listeners.host, joinStatusRequest);
        const first = await send();
        expect(first.status).toBe(200);
        expect(isSigned(first)).toBe(true);

        await proxy.close();
        const reply = await send();
        const ready = await sendRequest(server.listeners.feed, {
          path: "/ready",
          method: "GET",
        });
        expect(ready.status).toBe(503);
        expect(authority.serving()).toBe(true);
        expect(reply.status).toBe(503);
        expect(isSigned(reply)).toBe(false);
        const message = JSON.parse(reply.bytes.toString());
        expect(message.payload.code).toBe("recovery-paused");
        expect(message.meta.retryMs).toBeUndefined();
      } finally {
        await server.stop();
      }
    },
    30_000,
  );

for (const how of ["answer-lost", "request-lost"] as const)
  test.skipIf(!address)(
    `a host can tell whether a late COMMIT ${how === "answer-lost" ? "was stored" : "paused the Hub"}`,
    async () => {
      await using f = await prepared();
      await using proxy = await cutProxy(f.database.url);
      using authority = await openHub(proxy.url.href, f.anchor, {
        timeoutMs: 2_000,
        onFailure: () => undefined,
      });
      const server = await serveDecision(authority);
      try {
        await proxy.breakAt({ at: "COMMIT\0", how, delayAnswerMs: 1_500 });
        const reply = await sendRequest(
          server.listeners.host,
          joinStatusRequest,
        );
        const ready = await sendRequest(server.listeners.feed, {
          path: "/ready",
          method: "GET",
        });
        const kept = await f.database
          .owner`SELECT grant_rev::int FROM access_revision WHERE p='directory' AND subject=${grant.subject}`;
        const stored = how === "answer-lost";
        expect(await proxy.broken()).toBe(true);
        expect(ready.status).toBe(stored ? 200 : 503);
        expect(kept).toEqual(stored ? [{ grant_rev: grant.revision }] : []);
        expect(reply.status).toBe(503);
        expect(isSigned(reply)).toBe(false);
        const message = JSON.parse(reply.bytes.toString());
        if (stored) {
          expect(message).toMatchObject({
            payload: {
              code: "hub-busy",
              reason: expect.stringContaining("Try again"),
            },
            meta: { retryMs: 2_000 },
          });
          const next = await sendRequest(
            server.listeners.host,
            joinStatusRequest,
          );
          expect(next.status).toBe(200);
          expect(isSigned(next)).toBe(true);
          expect(positionOf(authority)).toBe(1);
        } else {
          expect(message.payload).toEqual({
            code: "recovery-paused",
            reason: "The Hub cannot verify its recovery state",
          });
          expect(message.meta.retryMs).toBeUndefined();
        }
      } finally {
        await server.stop();
      }
    },
    30_000,
  );

/** A Hub in which `stall` lets the next decision be stored, but leaves the
 * reply to it no way to be signed until `free`. */
async function stalling(engine: "SQLite" | "PostgreSQL") {
  await using cleanup = new AsyncDisposableStack();
  const quiet = { onFailure: () => undefined };
  if (engine === "PostgreSQL") {
    const f = cleanup.use(await prepared());
    const proxy = cleanup.use(await cutProxy(f.database.url));
    const authority = cleanup.use(
      await openHub(proxy.url.href, f.anchor, { timeoutMs: 2_000, ...quiet }),
    );
    const owned = cleanup.move();
    return {
      authority,
      async decide<T>(run: () => Promise<T>) {
        await proxy.breakAt({
          at: "COMMIT\0",
          how: "answer-lost",
          delayAnswerMs: 1_500,
        });
        return await run();
      },
      free: () => undefined,
      [Symbol.asyncDispose]: () => owned.disposeAsync(),
    };
  }
  const f = cleanup.use(recoveryFixture());
  const authority = cleanup.use(await open(f, quiet));
  const other = cleanup.use(new Database(f.config.databasePath));
  const owned = cleanup.move();
  return {
    authority,
    /** Another process takes the file as soon as the decision is stored. */
    async decide<T>(run: () => Promise<T>) {
      const decided = await run();
      other.run("BEGIN IMMEDIATE");
      return decided;
    },
    free: () => void other.run("ROLLBACK"),
    [Symbol.asyncDispose]: () => owned.disposeAsync(),
  };
}

for (const engine of ["SQLite", "PostgreSQL"] as const)
  test.skipIf(engine === "PostgreSQL" && !address)(
    `a Hub on ${engine} that cannot sign an admission does not ask the host to repeat it`,
    async () => {
      await using world = await stalling(engine);
      const { authority } = world;
      const consume = await reserveLaunch(authority);
      let isFirst = true;
      const server = await serve(authority, {
        async "effect.consume"({ message }) {
          const { id } = message as EffectConsumeRequest;
          const run = () => authority.consumeEffect(consume);
          const result = await (isFirst ? world.decide(run) : run());
          isFirst = false;
          if (!result.ok) throw new RequestRefusal("already-consumed");
          return {
            status: 200,
            message: {
              kind: "effect.admitted",
              v: 1,
              id: "admitted",
              replyTo: id,
              payload: result.value,
            },
          };
        },
      });
      const send = () =>
        sendRequest(
          server.listeners.host,
          signedRequest(
            hostKey.privateKey,
            "/v1/effect/consume",
            JSON.stringify({
              kind: "effect.consume",
              v: 1,
              id: "consume",
              payload: {
                workId: consume.workId,
                attempt: 1,
                leaseId: "f".repeat(32),
                grantRevision: 1,
                expectedEvidenceRevision: 1,
                reservationId,
                invocationId: consume.invocationId,
                journalTipSeq: consume.journalTipSeq,
                journalTipDigest: consume.journalTipDigest,
              },
            }),
            {
              ...initial,
              incarnation: runner.boot,
              created: Math.floor(
                Temporal.Now.instant().epochMilliseconds / 1_000,
              ),
            },
          ).message,
        );
      try {
        const reply = await send();
        world.free();
        expect(isSigned(reply)).toBe(false);
        expect(authority.effectStatus(reservationId)?.state).toBe(
          "possibly-started",
        );
        // The receipt is lost for good, so a repeat finds only that it was used.
        const repeat = await send();
        expect(isSigned(repeat)).toBe(true);
        expect(JSON.parse(repeat.bytes.toString()).payload.code).toBe(
          "already-consumed",
        );
        const { payload, meta } = JSON.parse(reply.bytes.toString());
        expect(payload).toEqual({
          code: "deadline-passed",
          reason:
            "The Hub could not sign the reply in time. Do not repeat the request. Check first what it did.",
        });
        expect(meta.retryMs).toBeUndefined();
        expect(reply.status).toBe(504);
      } finally {
        await server.stop();
      }
    },
    30_000,
  );

test.each([
  ["join.start", "/v1/join", "deadline-passed"],
  ["join.status", "/v1/join-status", "hub-busy"],
] as const)(
  "an unsigned reply to %s says whether its contract allows a repeat",
  async (kind, path, code) => {
    await using world = await stalling("SQLite");
    const { authority } = world;
    const server = await serve(authority, {
      async [kind]({ message }: HubRequest) {
        const { id, payload } = message as JoinStartRequest | JoinStatusRequest;
        await world.decide(() => authority.recordDirectoryGrant(grant));
        const joinId = "a".repeat(32);
        const { challenge } = payload;
        return {
          status: 200,
          message: {
            kind: kind === "join.start" ? "join.started" : kind,
            v: 1,
            id: "reply",
            replyTo: id,
            payload:
              kind === "join.start"
                ? {
                    joinId,
                    pollToken: JOIN_POLL_TOKEN,
                    userCode: "ABCDEFGH",
                    verificationUri: ORIGIN,
                    pollIntervalMs: 3_000,
                    expiresAtMs: 600_000,
                    challenge,
                  }
                : { joinId, challenge, status: "pending" },
          },
        };
      },
    });
    const keys = freshKeys();
    const start = {
      path,
      body: JSON.stringify({
        kind,
        v: 1,
        id: "join",
        payload: {
          role: "dispatcher",
          hostMode: "dispatcher",
          hostKind: "shared",
          totalSlots: 4,
          label: "runner",
          requestedScope: { repositories: ["acme/app"], queues: ["default"] },
          publicKey: keys.publicKey,
          keyFingerprint: keyFingerprint(keys.publicKey),
          encryptionPublicKey: keys.encryptionPublicKey,
          encryptionKeyFingerprint: keyFingerprint(keys.encryptionPublicKey),
          challenge: "c".repeat(43),
        },
      }),
    };
    try {
      const reply = await sendRequest(
        server.listeners.host,
        kind === "join.start" ? start : joinStatusRequest,
      );
      world.free();
      expect(isSigned(reply)).toBe(false);
      expect(JSON.parse(reply.bytes.toString()).payload.code).toBe(code);
    } finally {
      await server.stop();
    }
  },
);

test.skipIf(!address)(
  "the same decisions leave the same log entries and rows as over SQLite, and each engine restores the other's log",
  async () => {
    await using f = await prepared();
    await using g = await prepared();
    const lite = noted(f);
    const large = noted(g);
    {
      using hub = await openLite(f, { log: lite.anchor });
      await reserveLaunch(hub);
      await hub.stop();
    }
    {
      using hub = await openHub(g.url, large.anchor);
      await reserveLaunch(hub);
      expect(await hub.ready()).toBe(true);
      await hub.stop();
    }
    expect(large.entries.length).toBeGreaterThan(5);
    expect(numbered(large.entries)).toEqual(numbered(lite.entries));
    const rows = await postgresRows(g, RECORDED_TABLES);
    expect(numbered(rows)).toEqual(
      numbered(await sqliteRows(f, RECORDED_TABLES)),
    );
    expect(
      Object.values(rows).filter((found) => found.length).length,
    ).toBeGreaterThan(5);

    // Each empty store takes the other's log.
    const restore = {
      reason: "restore",
      expectedFence: { ...initial, coordinatorFenceToken: 2 },
    } as const;
    using fromLite = await openHub(
      g.url.replace(/[^/]*$/, new URL(f.url).pathname.slice(1)),
      f.anchor,
      restore,
    );
    using fromLarge = await openLite(g, {
      ...restore,
      log: g.anchor,
      coordinator: g.anchor,
    });
    expect(positionOf(fromLite)).toBe(positionOf(fromLarge));
    const restored = await postgresRows(f, RECORDED_TABLES);
    expect(numbered(restored)).toEqual(
      numbered(await sqliteRows(g, RECORDED_TABLES)),
    );
    // A restore withdraws the offers that nobody took.
    expect(numbered({ ...restored, offer: [] })).toEqual(
      numbered({ ...rows, offer: [] }),
    );
  },
  60_000,
);

for (const kill of KILLS)
  test.skipIf(!address)(
    `a Hub killed ${kill.replace("-", " ")} comes back with what its log holds`,
    async () => {
      await using f = await prepared();
      const child = Bun.spawnSync(
        [
          process.execPath,
          join(import.meta.dir, "postgres-recovery-hub.ts"),
          kill,
          f.url,
          join(f.dir, "anchor.sqlite"),
        ],
        { stdout: "pipe", stderr: "pipe", timeout: 30_000 },
      );
      expectSpawnKilled({
        ...child,
        exitCode: child.signalCode === "SIGKILL" ? null : child.exitCode,
      });
      const isLogged = kill !== "before-append";
      using hub = await openHub(f.url, f.anchor, {
        expectedFence: { ...initial, coordinatorFenceToken: 2 },
      });
      expect(positionOf(hub)).toBe(isLogged ? 2 : 1);
      // The caller asks again, and it is decided once.
      expect(await hub.recordDirectoryGrant(second)).toEqual({
        ok: true,
        changed: !isLogged,
      });
      expect(positionOf(hub)).toBe(2);
      // The same log restores the same rows into a SQLite file.
      const rows = await postgresRows(f, RECORDED_TABLES);
      await hub.stop();
      using _copy = await openLite(f, {
        reason: "restore",
        expectedFence: { ...initial, coordinatorFenceToken: 3 },
      });
      expect(await sqliteRows(f, RECORDED_TABLES)).toEqual(rows);
    },
    60_000,
  );

test.skipIf(!address)(
  "a lost answer to the COMMIT is found out, and a COMMIT that never arrived pauses the Hub until it recovers",
  async () => {
    await using f = await prepared();
    await using proxy = await cutProxy(f.database.url);
    const failures: unknown[] = [];
    const options = {
      timeoutMs: 2_000,
      onFailure: (error: unknown) => void failures.push(error),
    };
    using hub = await openHub(proxy.url.href, f.anchor, options);
    await proxy.breakAt({ at: "COMMIT\0", how: "answer-lost" });
    expect(await hub.recordDirectoryGrant(grant)).toEqual(accepted);
    expect(await proxy.broken()).toBe(true);
    // Finding out took the time of this turn. The next one has its own.
    await turn();
    expect(positionOf(hub)).toBe(1);
    // The new session records too, or this one would be refused.
    expect(
      await hub.applyDirectoryGrant({
        subject: grant.subject,
        revision: grant.revision,
        destination: "work",
      }),
    ).toEqual(accepted);
    // A read whose answer is lost says no once, and the next one finds out.
    await proxy.breakAt({ at: "SELECT fence,commits", how: "answer-lost" });
    expect(await hub.ready()).toBe(false);
    expect(await proxy.broken()).toBe(true);
    await turn();
    // For a while no other read makes the Hub wait on that server.
    const from = performance.now();
    expect(await hub.ready()).toBe(false);
    expect(performance.now() - from).toBeLessThan(options.timeoutMs / 4);
    await Bun.sleep(options.timeoutMs);
    expect(await hub.ready()).toBe(true);

    // A statement without an answer, before the log heard of the decision: it
    // left nothing, so the caller may ask again.
    const entries = positionOf(hub);
    await proxy.breakAt({
      at: "jig-hub-decisions",
      how: "answer-lost",
    });
    expect(await hub.recordDirectoryGrant(second)).toEqual({
      ok: false,
      code: "busy",
      postgresCode: "deadline",
    });
    expect(await proxy.broken()).toBe(true);
    await turn();
    expect(positionOf(hub)).toBe(entries);
    expect(failures).toEqual([]);

    await proxy.breakAt({ at: "COMMIT\0", how: "request-lost" });
    const paused = { ok: false, code: "recovery-paused" };
    expect(await hub.recordDirectoryGrant(second)).toMatchObject(paused);
    expect(failures).toHaveLength(1);
    expect(await hub.ready()).toBe(false);
    expect(await hub.recordDirectoryGrant(second)).toMatchObject(paused);
    await turn();
    const before = positionOf(hub);
    using next = await openHub(f.url, f.anchor, {
      expectedFence: { ...initial, coordinatorFenceToken: 2 },
    });
    expect(positionOf(next)).toBe((before ?? 0) + 1);
    expect(await next.recordDirectoryGrant(second)).toEqual({
      ok: true,
      changed: false,
    });
  },
  60_000,
);

/** What the server does to the database while it commits the next grant. */
const onNextGrant = (f: Prepared, change: string) =>
  f.database.owner
    .unsafe(
      `CREATE FUNCTION swapped() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${change}; RETURN NULL; END $$;
       CREATE CONSTRAINT TRIGGER swapped AFTER INSERT ON access_revision DEFERRABLE INITIALLY DEFERRED
         FOR EACH ROW EXECUTE FUNCTION swapped()`,
    )
    .simple();

for (const [name, change] of [
  ["another count of commits", "UPDATE database_origin SET commits=commits+1"],
  ["another instance", "UPDATE instance_root SET instance_id='another'"],
] as const)
  test.skipIf(!address)(
    `a COMMIT without an answer is not taken for stored on a database with ${name}`,
    async () => {
      await using f = await prepared();
      await using proxy = await cutProxy(f.database.url);
      const failures: unknown[] = [];
      using hub = await openHub(proxy.url.href, f.anchor, {
        timeoutMs: 2_000,
        onFailure: (error) => void failures.push(error),
      });
      await onNextGrant(f, change);
      await proxy.breakAt({ at: "COMMIT\0", how: "answer-lost" });
      expect(await hub.recordDirectoryGrant(grant)).toMatchObject({
        ok: false,
        code: "recovery-paused",
      });
      expect(await proxy.broken()).toBe(true);
      expect(failures).toHaveLength(1);
    },
    60_000,
  );

for (const [name, change, refusal] of [
  [
    "another instance's database",
    "UPDATE instance_root SET instance_id='another'",
    "Hub instance identity mismatch",
  ],
  [
    "an older copy of its own database",
    "UPDATE database_origin SET commits=commits-1",
    "The Hub database was replaced",
  ],
] as const)
  test.skipIf(!address)(
    `a new read session on ${name} reads nothing from it`,
    async () => {
      await using f = await prepared();
      const timeoutMs = 1_000;
      using hub = await openHub(f.url, f.anchor, {
        timeoutMs,
        onFailure: () => undefined,
      });
      expect(positionOf(hub)).toBe(0);
      expect(await hub.recordDirectoryGrant(grant)).toEqual(accepted);
      await f.database.owner.unsafe(change);
      await f.database
        .owner`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()`;
      // The first read finds its session gone, and the next one opens another.
      expect(() => positionOf(hub)).toThrow();
      await turn();
      expect(() => positionOf(hub)).toThrow(refusal);
      await Bun.sleep(timeoutMs);
      await expect(
        hub.readViewer(NOW, async (view) => view.feedPosition(NOW, []).serial),
      ).rejects.toThrow();
    },
    60_000,
  );

test.skipIf(!address)(
  "a decision that can't be undone for certain pauses the Hub at once, and a paused Hub records no clean end",
  async () => {
    await using f = await prepared();
    await using proxy = await cutProxy(f.database.url);
    let ends = 0;
    const recordRun: typeof f.anchor.recordRun = (...run) => {
      ends += 1;
      return f.anchor.recordRun(...run);
    };
    using hub = await openHub(
      proxy.url.href,
      { ...f.anchor, recordRun },
      { timeoutMs: 2_000, onFailure: () => undefined },
    );
    const before = ends;
    await proxy.breakAt({
      at: "INSERT INTO access_revision",
      how: "request-lost",
      alone: true,
    });
    expect(await hub.recordDirectoryGrant(grant)).toMatchObject({
      ok: false,
      code: "recovery-paused",
    });
    expect(await proxy.broken()).toBe(true);
    await hub.stop();
    expect(ends).toBe(before);
  },
  60_000,
);

test.skipIf(!address)(
  "a Hub whose log is ahead of its database records no clean end",
  async () => {
    await using f = await prepared();
    await using proxy = await cutProxy(f.database.url);
    let ends = 0;
    const recordRun: typeof f.anchor.recordRun = (...run) => {
      ends += 1;
      return f.anchor.recordRun(...run);
    };
    using hub = await openHub(
      proxy.url.href,
      { ...f.anchor, recordRun },
      { timeoutMs: 2_000, onFailure: () => undefined },
    );
    const before = ends;
    await proxy.breakAt({ at: "COMMIT\0", how: "request-lost" });
    expect(await hub.recordDirectoryGrant(grant)).toMatchObject({
      ok: false,
      code: "recovery-paused",
    });
    await turn();
    await hub.stop();
    expect(ends).toBe(before);
  },
  60_000,
);

test.skipIf(!address)(
  "a Hub that another start has fenced decides, signs and counts nothing more",
  async () => {
    await using f = await prepared();
    const silent = { onFailure: () => undefined };
    using old = await openHub(f.url, f.anchor, silent);
    expect(await old.recordDirectoryGrant(grant)).toEqual(accepted);
    using next = await openHub(f.url, f.anchor, {
      expectedFence: { ...initial, coordinatorFenceToken: 2 },
    });
    const rows = await postgresRows(f);
    expect(await old.recordDirectoryGrant(second)).toMatchObject({
      ok: false,
      code: "recovery-paused",
    });
    expect(await old.sign(() => "signed")).toMatchObject({ ok: false });
    expect(await old.ready()).toBe(false);
    expect(await postgresRows(f)).toEqual(rows);
    expect(await next.recordDirectoryGrant(second)).toEqual(accepted);
  },
  60_000,
);

test.skipIf(!address)(
  "a Hub that starts while another one commits waits for it, and gives up rather than decide beside it",
  async () => {
    await using f = await prepared();
    const logged = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    using old = await openHub(f.url, {
      ...f.anchor,
      async append(entry) {
        const added = await f.anchor.append(entry);
        logged.resolve();
        await release.promise;
        return added;
      },
    });
    const deciding = old.recordDirectoryGrant(grant);
    await logged.promise;
    const start = (coordinatorFenceToken: number) =>
      openHub(f.url, f.anchor, {
        expectedFence: { ...initial, coordinatorFenceToken },
        timeoutMs: 1_000,
        onFailure: () => undefined,
      });
    await expect(start(2)).rejects.toThrow("unavailable");
    release.resolve();
    expect(await deciding).toEqual(accepted);
    {
      using next = await start(3);
      expect(positionOf(next)).toBe(1);
    }
    // Also beside one that wrote nothing which the start reads or writes.
    await f.database.owner.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('jig-hub-decisions'))`;
      await expect(start(4)).rejects.toThrow("unavailable");
    });
    using last = await start(5);
    expect(positionOf(last)).toBe(1);
  },
  60_000,
);

test.skipIf(!address)(
  "a decision doesn't wait for the server's upkeep of its tables",
  async () => {
    await using f = await prepared();
    using hub = await openHub(f.url, f.anchor);
    await f.database.owner.begin(async (tx) => {
      // The lock that a vacuum holds, on each table of the Hub.
      await tx.unsafe(`DO $$ DECLARE name regclass; BEGIN
        FOR name IN SELECT oid FROM pg_class
          WHERE relkind='r' AND relnamespace=current_schema()::regnamespace
        LOOP EXECUTE format('LOCK TABLE %s IN SHARE UPDATE EXCLUSIVE MODE',name); END LOOP;
      END $$`);
      expect(await hub.recordDirectoryGrant(grant)).toEqual(accepted);
    });
  },
  60_000,
);

test.skipIf(!address)(
  "a database that lacks the last commits, or got others, decides nothing",
  async () => {
    for (const change of ["commits-1", "commits+1"]) {
      await using f = await prepared();
      using hub = await openHub(f.url, f.anchor, {
        onFailure: () => undefined,
      });
      expect(await hub.recordDirectoryGrant(grant)).toEqual(accepted);
      // The reads have their session already.
      expect(positionOf(hub)).toBe(1);
      await f.database.owner.unsafe(
        `UPDATE database_origin SET commits=${change}`,
      );
      expect(await hub.ready()).toBe(false);
      expect(await hub.recordDirectoryGrant(second)).toMatchObject({
        ok: false,
        code: "recovery-paused",
      });
      expect(positionOf(hub)).toBe(1);
    }
  },
  60_000,
);

test.skipIf(!address)(
  "reads see what is committed while a decision waits for its log, and a held reader keeps its moment",
  async () => {
    await using f = await prepared();
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let isHeld = false;
    using hub = await openHub(f.url, {
      ...f.anchor,
      async append(entry) {
        if (isHeld) {
          reached.resolve();
          await release.promise;
        }
        return f.anchor.append(entry);
      },
    });
    expect(await hub.recordDirectoryGrant(grant)).toEqual(accepted);
    const held = Promise.withResolvers<void>();
    const decided = Promise.withResolvers<void>();
    const reading = hub.readViewer(NOW, async (view) => {
      const read = () => view.feedPosition(NOW, []).serial;
      const before = read();
      held.resolve();
      await decided.promise;
      return [before, read()];
    });
    await held.promise;
    isHeld = true;
    const deciding = hub.recordDirectoryGrant(second);
    await reached.promise;
    const revisions = () =>
      hub.unconfirmedDirectoryGrants().map(({ revision }) => revision);
    expect(revisions()).toEqual([1]);
    expect(positionOf(hub)).toBe(1);
    release.resolve();
    expect(await deciding).toEqual(accepted);
    expect(revisions()).toEqual([2]);
    expect(positionOf(hub)).toBe(2);
    decided.resolve();
    const [before, after] = await reading;
    expect(after).toBe(before);
    const later = await hub.readViewer(
      NOW,
      async (view) => view.feedPosition(NOW, []).serial,
    );
    expect(later).toBeGreaterThan(before ?? 0);
  },
  60_000,
);

/** A pass that keeps so many failed reads as one decision. */
const failedReads = (
  hub: Pick<storage.RecoveredHubStorage, "recordReadsTogether">,
  count: number,
  observedAtMs = 960,
) =>
  Promise.all(
    hub.recordReadsTogether((writes) =>
      Array.from({ length: count }, (_, n) =>
        writes.recordCoverageGap({
          ...pull,
          target: `["pull",${n + 1}]`,
          reason: "server-fault",
          holdUntilAtMs: 2_000,
          observedAtMs,
        }),
      ),
    ),
  );

test.skipIf(!address)(
  "a restore may take longer than the deadline, and a decision that would is refused whole",
  async () => {
    await using f = await prepared();
    const many = 4_000;
    {
      using lite = await openLite(f);
      expect(new Set(await failedReads(lite, many))).toEqual(
        new Set([accepted]),
      );
      await lite.stop();
    }
    const timeoutMs = 2_000;
    using hub = await openHub(f.url, f.anchor, {
      reason: "restore",
      expectedFence: { ...initial, coordinatorFenceToken: 2 },
      timeoutMs,
    });
    const sequence = () => hub.partitionHead(pull.partition)?.sequence;
    expect(sequence()).toBe(1);
    const rows = await postgresRows(f, RECORDED_TABLES);
    expect(rows).toEqual(await sqliteRows(f, RECORDED_TABLES));

    // From here on the Hub serves, and nobody may wait that long.
    let longest = 0;
    let last = performance.now();
    const watch = setInterval(() => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }, 1);
    const refused = await failedReads(hub, many);
    await Bun.sleep(5);
    clearInterval(watch);
    expect(new Set(refused.map((answer) => answer.ok || answer.code))).toEqual(
      new Set(["busy"]),
    );
    // The rest is what the machine itself may add.
    expect(longest).toBeLessThan(timeoutMs + 300);
    // The waits of one turn share the deadline, and the batch used it up. The
    // timer above may run before the Hub starts to count anew; this runs after.
    await turn();
    expect(sequence()).toBe(1);
    expect(await postgresRows(f, RECORDED_TABLES)).toEqual(rows);
    expect(await hub.ready()).toBe(true);
    expect(new Set(await failedReads(hub, 20, 970))).toEqual(
      new Set([accepted]),
    );
    expect(sequence()).toBe(2);
  },
  60_000,
);
