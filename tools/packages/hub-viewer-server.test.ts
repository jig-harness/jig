import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectHub } from "../../packages/harness/src/hub/client.ts";
import { runWatch } from "../../packages/harness/src/hub/watch.ts";
import {
  applyRecoveredViewerRequest,
  createSqliteViewerWorkStore,
} from "../../packages/hub/src/adapters/viewer/sqlite-work-store.ts";
import { sha256 } from "../../packages/hub/src/core/viewer/authority.ts";
import {
  refuse,
  succeed,
  type LiveViewerGrant,
  type ViewerProjection,
  type ViewerTokenDirectory,
  type ViewerTokenRecord,
  type ViewerTokenTransaction,
} from "../../packages/hub/src/core/viewer/ports.ts";
import type {
  RecoveryEntry,
  RecoveryLogPort,
} from "../../packages/hub/src/recovery-log/port.ts";
import { createPrivateViewerFeed } from "../../packages/hub/src/viewer/http.ts";
import type { WatchRecord } from "../../packages/protocol/src/contract/entry.ts";

const now = 1_800_000_000_000;
const human = "viewer-human";
const service = "viewer-service";
const tokens = {
  cli: "fixture-cli",
  mcp: "fixture-mcp",
  service: "fixture-service",
};

async function viewerDirectory(options: {
  cliRepositories?: string[];
  initialRepositories?: string[];
}) {
  const grants = new Map<string, LiveViewerGrant>();
  const records = new Map<string, ViewerTokenRecord>();
  const subscriptions = new Map<string, Set<() => void>>();
  const spent = new Set<string>();
  for (const [index, [channel, raw]] of Object.entries(tokens).entries()) {
    const principalId = channel === "service" ? service : human;
    const grant: LiveViewerGrant = {
      principalId,
      principalKind: channel === "service" ? "service" : "human",
      repositories: options.initialRepositories ?? [
        "sample/widgets",
        "sample/other",
      ],
      capabilities: ["work.read", "work.operate"],
      grantRevision: 7,
      scopeDigest: `sha256:${"a".repeat(64)}`,
      fleetScope: "none",
      expiresAtMs: now + 86_400_000,
    };
    grants.set(principalId, grant);
    const tokenId = String(index + 1).repeat(32);
    records.set(tokenId, {
      tokenId,
      principalId,
      label: "Fixture",
      secretHash: await sha256(raw),
      tokenClass:
        channel === "service"
          ? "service-read"
          : channel === "cli"
            ? "human-cli"
            : "human-mcp",
      repositories:
        channel === "cli"
          ? (options.cliRepositories ?? ["sample/widgets"])
          : ["sample/widgets"],
      capabilities: grant.capabilities,
      grantRevision: grant.grantRevision,
      createdAtMs: now,
      expiresAtMs: now + 60_000,
      renewedUntilMs: now + 86_400_000,
      revokedAtMs: null,
    });
  }
  const notify = (principal: string) => {
    for (const change of subscriptions.get(principal) ?? []) change();
  };
  function writeWaiter() {
    return {
      entered: Promise.withResolvers<void>(),
      proceed: Promise.withResolvers<void>(),
      finished: Promise.withResolvers<void>(),
    };
  }
  let delayed: ReturnType<typeof writeWaiter> | undefined;
  const transaction = (grant: LiveViewerGrant): ViewerTokenTransaction => {
    const owner = grant.principalId;
    const owns = (record: ViewerTokenRecord) => record.principalId === owner;
    const active = () => [...records.values()].filter(owns);
    return {
      grant,
      token: (id) => {
        const row = records.get(id);
        return row !== undefined && owns(row) ? row : undefined;
      },
      activeCount: (at) =>
        active().filter(
          (row) => row.revokedAtMs === null && row.expiresAtMs > at,
        ).length,
      listAfter: (after, limit) =>
        active()
          .filter((row) => row.tokenId > after)
          .sort((a, b) => (a.tokenId < b.tokenId ? -1 : 1))
          .slice(0, limit),
      spent: (operation, key) =>
        spent.has(JSON.stringify([owner, operation, key])),
      issue: (record, key) => {
        spent.add(JSON.stringify([owner, "issue", key]));
        records.set(record.tokenId, record);
        notify(owner);
        return succeed(undefined);
      },
      rotate: (prior, next, key) => {
        spent.add(JSON.stringify([owner, "refresh", key]));
        records.set(prior.tokenId, prior);
        records.set(next.tokenId, next);
        notify(owner);
        return succeed(undefined);
      },
      revoke: (ids, time) => {
        for (const id of ids) {
          const record = records.get(id);
          if (
            record !== undefined &&
            owns(record) &&
            record.revokedAtMs === null
          )
            records.set(id, { ...record, revokedAtMs: time });
        }
        notify(owner);
        return succeed(undefined);
      },
    };
  };
  const directory: ViewerTokenDirectory = {
    find(hash, _signal) {
      const token = [...records.values()].find(
        (record) => record.secretHash === hash,
      );
      const grant = token && grants.get(token.principalId);
      return token && grant
        ? succeed({ token, grant, teamIds: [], visibleHostIds: [] })
        : refuse("unauthorized", "Unknown viewer token.");
    },
    subscribe(id, _tokenId, callback) {
      const subscribers = subscriptions.get(id) ?? new Set();
      subscribers.add(callback);
      subscriptions.set(id, subscribers);
      return () => {
        subscribers.delete(callback);
      };
    },
    async read(id, _signal, read) {
      const grant = grants.get(id);
      return grant
        ? read(transaction(grant))
        : refuse("unauthorized", "Unknown viewer.");
    },
    async write(id, _signal, write) {
      const current = delayed;
      delayed = undefined;
      if (current) {
        current.entered.resolve();
        await current.proceed.promise;
      }
      try {
        const grant = grants.get(id);
        return grant
          ? await write(transaction(grant))
          : refuse("unauthorized", "Unknown viewer.");
      } finally {
        current?.finished.resolve();
      }
    },
  };
  return {
    directory,
    records,
    holdNextWrite() {
      delayed = writeWaiter();
      return delayed;
    },
    replaceRepositories(repositories: string[]) {
      const grant = grants.get(human);
      if (grant === undefined) throw new Error("Missing fixture grant.");
      grants.set(human, {
        ...grant,
        repositories,
        grantRevision: grant.grantRevision + 1,
      });
      notify(human);
    },
  };
}

async function waitUntil(
  condition: () => boolean,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() >= deadline)
      throw new Error("Condition was not met before the deadline.");
    await Bun.sleep(1);
  }
}

async function openFixture(
  options: {
    dropAppendConfirmation?: boolean;
    cliRepositories?: string[];
    initialRepositories?: string[];
    pauseFailures?: number;
    holdChanges?: { entered: () => void; proceed: Promise<void> };
    changesFailure?: { entered: () => void; failure: Promise<unknown> };
    onDefect?: (event: { traceId: string; category: string }) => void;
  } = {},
) {
  const path = mkdtempSync(join(tmpdir(), "jig-viewer-store-"));
  const database = new Database(join(path, "hub.sqlite"));
  database.exec(
    readFileSync(
      new URL("../../design/hub-storage/authority.sql", import.meta.url),
      "utf8",
    ),
  );
  database.run("INSERT INTO instance_root VALUES (1, 'hub', 1, 'fixture', 0)");
  database.run(
    "INSERT INTO partition_head VALUES ('work', 'work', 0, NULL, NULL)",
  );
  database.run(
    "INSERT INTO work_order VALUES ('work', 'work-7', 'sample/widgets', 42, 0, NULL, 3, 'eligible')",
  );
  const { directory, records, holdNextWrite, replaceRepositories } =
    await viewerDirectory(options);
  const tokenPageKey = await crypto.subtle.generateKey(
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  const entries: RecoveryEntry[] = [];
  let paused = false;
  let fenceGap = false;
  let pauseFailures = options.pauseFailures ?? 0;
  let pauseCalls = 0;
  const recovery: RecoveryLogPort = {
    async append(entry) {
      expect(
        database.query("SELECT COUNT(*) AS count FROM replay").get(),
      ).toEqual({ count: entries.length });
      const seq = entries.length + 1;
      const digest = await sha256(JSON.stringify(entry));
      entries.push({ ...entry, seq, digest });
      return options.dropAppendConfirmation
        ? { ok: false, code: "unavailable" }
        : { ok: true, value: { seq, digest } };
    },
    async readTail() {
      return { ok: false, code: "unavailable" };
    },
  };
  let latest = Promise.resolve();
  const applyControl = (db: Database) => {
    db.run(
      "UPDATE work_order SET evaluation = evaluation + 1, evidence_rev = 43, remaining = remaining - 1 WHERE work_id = 'work-7'",
    );
  };
  const workStore = (db: Database) =>
    createSqliteViewerWorkStore({
      database: db,
      recovery,
      fence: () =>
        paused || fenceGap
          ? undefined
          : { instanceId: "hub", coordinatorFenceToken: 1, recoveryEpoch: 0 },
      nowMs: () => now,
      async withWriters(_signal, body) {
        const previous = latest;
        const turn = Promise.withResolvers<void>();
        latest = turn.promise;
        await previous;
        try {
          return await body();
        } finally {
          turn.resolve();
        }
      },
      verifyAccess(access) {
        return access.repositories.includes("sample/widgets")
          ? succeed(undefined)
          : refuse("outside-scope", "No work grant.");
      },
      readWork(workId) {
        const row = db
          .query<
            { evidence_rev: number; remaining: number; target: string },
            [string]
          >(
            "SELECT evidence_rev, remaining, target FROM work_order WHERE work_id = ?",
          )
          .get(workId);
        return row
          ? succeed({
              repoId: row.target,
              evidenceRevision: row.evidence_rev,
              remainingRetries: row.remaining,
              held: false,
              humanStopped: false,
              activeAttempt: null,
            })
          : refuse("not-found", "Unknown work.");
      },
      applyControl: () => applyControl(db),
      pause: () => {
        pauseCalls++;
        if (pauseFailures > 0) {
          pauseFailures--;
          throw new Error("The shared pause could not be established.");
        }
        paused = true;
      },
    });
  const poll = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const readNotFound = () => refuse("not-found", "No fixture rows.");
  const projection: ViewerProjection = {
    "health.check": readNotFound,
    "viewer.snapshot"(_payload, { access }) {
      return succeed({
        cursor: "snapshot-cursor",
        streamSeq: 14,
        page: {
          hasMore: false,
          nextCursor: null,
          limit: 200,
          totalEstimate: access.repositories.length,
          watermarkRevision: 14,
        },
        rows: access.repositories.map((repoId, index) => ({
          repoId,
          workId: `work-${index}`,
          state: "queued",
          evidenceRevision: 14,
          updatedAtMs: now,
        })),
        inbox: [],
        health: {
          quarantineActive: false,
          activeHosts: 0,
          degradedSources: [],
          escalatedEffects: 0,
        },
      });
    },
    "work.list": readNotFound,
    "work.show": readNotFound,
    "receipt.get": readNotFound,
    "thread.get": readNotFound,
    "host.capacity": readNotFound,
    async "viewer.changes"(_payload, { signal }) {
      if (options.holdChanges !== undefined) {
        options.holdChanges.entered();
        await options.holdChanges.proceed;
        return succeed({
          cursor: "held-cursor",
          streamSeq: 13,
          updates: [],
          removals: [],
        });
      }
      if (options.changesFailure !== undefined) {
        options.changesFailure.entered();
        await options.changesFailure.failure;
      }
      await new Promise<void>((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            cancelled.resolve();
            resolve();
          },
          { once: true },
        );
        poll.resolve();
      });
      return succeed({
        cursor: "hidden-cursor",
        streamSeq: 13,
        updates: [],
        removals: ["hidden-work"],
      });
    },
  };
  const handler = (db: Database, onDefect = options.onDefect) =>
    createPrivateViewerFeed({
      instanceId: "hub",
      directory,
      tokenPageKey,
      projection,
      requests: workStore(db),
      nowMs: () => now,
      ...(onDefect === undefined ? {} : { onDefect }),
      async browserTokenSession(request, write) {
        if (
          write &&
          (request.headers.get("origin") !== "https://viewer.invalid" ||
            request.headers.get("x-jig-csrf") !== "fixture-csrf")
        )
          return refuse("csrf-failed", "Invalid proof.");
        return succeed({ principalId: human, authenticatedAtMs: now });
      },
    });
  const listen = (db: Database) =>
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: handler(db),
    });
  return {
    path,
    database,
    listen,
    entries,
    poll,
    cancelled,
    records,
    holdNextWrite,
    replaceRepositories,
    handler,
    pauseCalls: () => pauseCalls,
    setFenceGap(value: boolean) {
      fenceGap = value;
    },
    restore(entry: RecoveryEntry) {
      const recovered = applyRecoveredViewerRequest(database, entry, () =>
        applyControl(database),
      );
      if (recovered.ok && recovered.value) paused = false;
      return recovered;
    },
  };
}

function post(
  base: URL,
  path: string,
  body: unknown,
  token?: string,
  headers?: Record<string, string>,
) {
  return fetch(new URL(path, base), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      ...headers,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(3_000),
  });
}

const frame = (kind: string, payload: object) => ({
  kind,
  v: 1,
  id: "fixture",
  payload,
});
const rpc = (method: string, params?: object) => ({
  jsonrpc: "2.0",
  id: 1,
  method,
  params,
});
const tool = (name: string, args: object) =>
  rpc("tools/call", { name, arguments: args });
const retry = {
  workId: "work-7",
  expectedEvidenceRevision: 42,
  idempotencyKey: "retry-work-7",
};

test("feed and MCP share one durable keyed request across concurrent calls and reopen", async () => {
  const { path, database, listen, entries } = await openFixture();
  const server = listen(database);
  let reopened: Database | undefined;
  let restarted: ReturnType<typeof listen> | undefined;
  try {
    const [feed, mcp] = await Promise.all([
      post(
        server.url,
        "/feed/requests/retry",
        frame("work.retry", retry),
        tokens.cli,
      ),
      post(
        server.url,
        "/mcp",
        tool("hub_work_retry", {
          idempotencyKey: retry.idempotencyKey,
          expectedEvidenceRevision: 42,
          workId: retry.workId,
        }),
        tokens.mcp,
      ),
    ]);
    expect([feed.status, mcp.status]).toEqual([200, 200]);
    expect(feed.headers.get("cache-control")).toBe("no-store");
    const first = (await feed.json()) as {
      payload: { requestId: string; state: string };
    };
    const repeat = (await mcp.json()) as {
      result: { structuredContent: typeof first };
    };
    expect(repeat.result.structuredContent.payload.requestId).toBe(
      first.payload.requestId,
    );
    expect(first.payload.state).toBe("recorded");
    expect(entries).toHaveLength(1);
    await server.stop(true);
    database.close();
    reopened = new Database(join(path, "hub.sqlite"));
    restarted = listen(reopened);
    const replay = await post(
      restarted.url,
      "/feed/requests/retry",
      frame("work.retry", retry),
      tokens.cli,
    );
    expect(await replay.json()).toMatchObject({
      payload: { requestId: first.payload.requestId },
    });
    const conflict = await post(
      restarted.url,
      "/mcp",
      tool("hub_work_retry", { ...retry, expectedEvidenceRevision: 43 }),
      tokens.mcp,
    );
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({
      error: { data: { payload: { code: "key-reused" } } },
    });
    const changedWork = await post(
      restarted.url,
      "/feed/requests/retry",
      frame("work.retry", {
        ...retry,
        workId: "absent-work",
      }),
      tokens.cli,
    );
    expect(changedWork.status).toBe(409);
    expect(await changedWork.json()).toMatchObject({
      payload: { code: "key-reused" },
    });
    const status = await post(
      restarted.url,
      "/feed/requests/show",
      frame("request.show", { requestId: first.payload.requestId }),
      tokens.cli,
    );
    expect(await status.json()).toMatchObject({
      kind: "request.status",
      payload: { requestId: first.payload.requestId, state: "recorded" },
    });
    expect(entries).toHaveLength(1);
  } finally {
    if (restarted) await restarted.stop(true);
    await server.stop(true);
    reopened?.close();
    database.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test("a narrowed grant resets a held watch before a scoped snapshot", async () => {
  const { path, database, listen, poll, replaceRepositories } =
    await openFixture({
      cliRepositories: ["sample/widgets", "sample/other"],
    });
  const server = listen(database);
  const controller = new AbortController();
  try {
    const connection = connectHub(
      { JIG_HUB_URL: server.url.origin, JIG_HUB_TOKEN: tokens.cli },
      controller.signal,
    );
    expect("client" in connection).toBe(true);
    if (!("client" in connection)) return;
    const output: WatchRecord[] = [];
    const watch = runWatch(
      connection.client,
      { startCursor: "fixture-cursor" },
      controller.signal,
      async (text) => {
        const records = text
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as WatchRecord);
        output.push(...records);
        if (records.some((record) => record.kind === "watch.snapshot"))
          controller.abort();
      },
    );
    await poll.promise;
    replaceRepositories(["sample/widgets"]);
    expect(await watch).toBeUndefined();
    expect(output).toMatchObject([
      {
        kind: "watch.reset",
        payload: { reason: "grant-narrowed", grantRevision: 8 },
      },
      {
        kind: "watch.snapshot",
        payload: { grantRevision: 8, rows: [{ repoId: "sample/widgets" }] },
      },
    ]);
  } finally {
    controller.abort();
    await server.stop(true);
    database.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test("a wider grant cannot restart a held watch with more visibility", async () => {
  const { path, database, listen, poll, replaceRepositories } =
    await openFixture({
      cliRepositories: ["sample/widgets", "sample/other"],
      initialRepositories: ["sample/widgets"],
    });
  const server = listen(database);
  try {
    const pending = post(
      server.url,
      "/feed/changes",
      frame("viewer.changes", { cursor: "cursor", waitMs: 30_000 }),
      tokens.cli,
    );
    await poll.promise;
    replaceRepositories(["sample/widgets", "sample/other"]);
    const changed = await pending;
    expect(changed.status).toBe(403);
    expect(await changed.json()).toMatchObject({
      payload: { code: "grant-changed" },
    });
  } finally {
    await server.stop(true);
    database.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test.each([
  {
    verb: "issue",
    payload: {
      idempotencyKey: "issue-key",
      label: "CLI",
      tokenClass: "human-cli",
      capabilities: ["work.read"],
      repositories: ["sample/widgets"],
      ttlMs: 120_000,
    },
    proof: { origin: "https://viewer.invalid", "x-jig-csrf": "fixture-csrf" },
  },
  {
    verb: "refresh",
    payload: { idempotencyKey: "refresh-key", tokenId: "1".repeat(32) },
    proof: { origin: "https://viewer.invalid", "x-jig-csrf": "fixture-csrf" },
  },
  {
    verb: "revoke",
    payload: { idempotencyKey: "revoke-key", tokenId: "1".repeat(32) },
    proof: { authorization: `Bearer ${tokens.cli}` },
  },
])(
  "an expired $verb request cannot write tokens after entering the directory transaction",
  async ({ verb, payload, proof }) => {
    const { path, database, handler, holdNextWrite, records } =
      await openFixture();
    const fetch = handler(database);
    const before = [...records.values()];
    const pending = holdNextWrite();
    try {
      const controller = new AbortController();
      const reply = fetch(
        new Request(`https://viewer.invalid/feed/tokens/${verb}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...proof },
          body: JSON.stringify(frame(`viewer.token.${verb}`, payload)),
          signal: controller.signal,
        }),
      );
      await pending.entered.promise;
      controller.abort();
      const expired = await reply;
      expect(expired.status).toBe(504);
      pending.proceed.resolve();
      await pending.finished.promise;
      expect([...records.values()]).toEqual(before);
    } finally {
      pending.proceed.resolve();
      database.close();
      rmSync(path, { recursive: true, force: true });
    }
  },
);

test("private MCP permits only generated tools and rejects personal writes by service credentials", async () => {
  const { path, database, listen, entries } = await openFixture();
  const server = listen(database);
  try {
    const noBearer = await post(server.url, "/mcp", rpc("tools/list"));
    expect(noBearer.status).toBe(401);
    const fromBrowser = await post(
      server.url,
      "/mcp",
      rpc("tools/list"),
      tokens.mcp,
      { origin: "https://viewer.invalid" },
    );
    expect(fromBrowser.status).toBe(403);
    const listed = await post(
      server.url,
      "/mcp",
      rpc("tools/list"),
      tokens.mcp,
    );
    const body = (await listed.json()) as {
      result: { tools: { name: string; inputSchema: unknown }[] };
    };
    expect(
      body.result.tools.find((item) => item.name === "hub_work_retry")
        ?.inputSchema,
    ).toMatchObject({
      additionalProperties: false,
      required: ["workId", "expectedEvidenceRevision", "idempotencyKey"],
    });
    const denied = await post(
      server.url,
      "/mcp",
      tool("hub_work_retry", retry),
      tokens.service,
    );
    expect(denied.status).toBe(403);
    for (const name of [
      "hub_answer",
      "browser.personal.write",
      "effect.consume",
    ]) {
      const result = await post(
        server.url,
        "/mcp",
        tool(name, {}),
        tokens.service,
      );
      expect(result.status).toBe(400);
      expect(await result.json()).toMatchObject({ error: { code: -32602 } });
    }
    expect(entries).toHaveLength(0);
  } finally {
    await server.stop(true);
    database.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test("revoking a bearer aborts an in-flight poll before it can release rows", async () => {
  const { path, database, listen, poll, cancelled } = await openFixture();
  const server = listen(database);
  try {
    const pending = post(
      server.url,
      "/feed/changes",
      frame("viewer.changes", { cursor: "cursor", waitMs: 30_000 }),
      tokens.cli,
    );
    await poll.promise;
    const revoked = await post(
      server.url,
      "/feed/tokens/revoke",
      frame("viewer.token.revoke", {
        tokenId: "1".repeat(32),
        idempotencyKey: "revocation",
      }),
      tokens.cli,
    );
    expect(revoked.status).toBe(200);
    await cancelled.promise;
    const stopped = await pending;
    expect(stopped.status).toBe(401);
    const body = await stopped.text();
    expect(body).toContain("token-revoked");
    expect(body).not.toContain("hidden-work");
  } finally {
    await server.stop(true);
    database.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test("a transient fence gap in a read-only lookup does not pause admission", async () => {
  const { path, database, handler, pauseCalls, setFenceGap } =
    await openFixture();
  const fetch = handler(database);
  const lookup = () =>
    fetch(
      new Request("https://viewer.invalid/feed/requests/show", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${tokens.cli}`,
        },
        body: JSON.stringify(
          frame("request.show", { requestId: "missing-request" }),
        ),
      }),
    );
  try {
    setFenceGap(true);
    const paused = await lookup();
    expect(paused.status).toBe(503);
    expect(await paused.json()).toMatchObject({
      payload: { code: "recovery-paused" },
    });
    expect(pauseCalls()).toBe(0);

    setFenceGap(false);
    const found = await lookup();
    expect(found.status).toBe(404);
    expect(await found.json()).toMatchObject({
      payload: { code: "not-found" },
    });
  } finally {
    database.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test("an uncertain append pauses admission and a verified replay restores the original receipt", async () => {
  const { path, database, listen, entries, restore } = await openFixture({
    dropAppendConfirmation: true,
  });
  const server = listen(database);
  let restarted: ReturnType<typeof listen> | undefined;
  try {
    for (let i = 0; i < 2; i++) {
      const result = await post(
        server.url,
        "/feed/requests/retry",
        frame("work.retry", retry),
        tokens.cli,
      );
      expect(result.status).toBe(503);
      expect(await result.json()).toMatchObject({
        payload: { code: "recovery-paused" },
      });
    }
    expect(entries).toHaveLength(1);
    expect(
      database.query("SELECT COUNT(*) AS count FROM replay").get(),
    ).toEqual({ count: 0 });
    const entry = entries[0];
    if (entry === undefined) throw new Error("Missing test recovery entry");
    expect(new TextDecoder().decode(entry.payload)).toBe(
      '{"expectedEvidenceRevision":42,"workId":"work-7"}',
    );
    expect(restore(entry)).toEqual({ ok: true, value: true });
    restarted = listen(database);
    const result = await post(
      restarted.url,
      "/mcp",
      tool("hub_work_retry", retry),
      tokens.mcp,
    );
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({
      result: { structuredContent: { payload: { requestId: entry.opId } } },
    });
    expect(entries).toHaveLength(1);
  } finally {
    if (restarted) await restarted.stop(true);
    await server.stop(true);
    database.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test("a failed shared pause keeps admission closed and retries the transition", async () => {
  const { path, database, handler, entries, pauseCalls } = await openFixture({
    dropAppendConfirmation: true,
    pauseFailures: 1,
  });
  const fetch = handler(database);
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await fetch(
        new Request("https://viewer.invalid/feed/requests/retry", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${tokens.cli}`,
          },
          body: JSON.stringify(frame("work.retry", retry)),
        }),
      );
      expect(result.status).toBe(503);
      expect(await result.json()).toMatchObject({
        payload: { code: "recovery-paused" },
      });
    }
    expect(entries).toHaveLength(1);
    expect(pauseCalls()).toBe(2);
  } finally {
    database.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test("a late failure from abandoned viewer work reaches the defect callback", async () => {
  const entered = Promise.withResolvers<void>();
  const failure = Promise.withResolvers<never>();
  const defects: { traceId: string; category: string }[] = [];
  const { path, database, handler } = await openFixture({
    changesFailure: {
      entered: () => entered.resolve(),
      failure: failure.promise,
    },
    onDefect: (event) => defects.push(event),
  });
  const fetch = handler(database);
  try {
    const controller = new AbortController();
    const pending = fetch(
      new Request("https://viewer.invalid/feed/changes", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${tokens.cli}`,
        },
        body: JSON.stringify(
          frame("viewer.changes", { cursor: "cursor", waitMs: 30_000 }),
        ),
        signal: controller.signal,
      }),
    );
    await entered.promise;
    controller.abort();
    const response = await pending;
    expect(response.status).toBe(504);
    failure.reject(new Error("late local failure"));
    await waitUntil(() => defects.length === 1);
    expect(defects[0]).toEqual({
      traceId: expect.any(String),
      category: "unknown",
    });
  } finally {
    failure.reject(new Error("test cleanup"));
    database.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test("admission stays accounted until abandoned viewer work settles", async () => {
  let entered = 0;
  const allEntered = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const { path, database, handler } = await openFixture({
    holdChanges: {
      entered: () => {
        entered++;
        if (entered === 128) allEntered.resolve();
      },
      proceed: proceed.promise,
    },
  });
  const fetch = handler(database);
  const changes = (signal?: AbortSignal) =>
    fetch(
      new Request("https://viewer.invalid/feed/changes", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${tokens.cli}`,
        },
        body: JSON.stringify(
          frame("viewer.changes", { cursor: "cursor", waitMs: 30_000 }),
        ),
        ...(signal === undefined ? {} : { signal }),
      }),
    );
  try {
    const controllers: AbortController[] = [];
    const pending: Promise<Response>[] = [];
    for (let index = 0; index < 128; index++) {
      const controller = new AbortController();
      controllers.push(controller);
      pending.push(changes(controller.signal));
    }
    await allEntered.promise;
    for (const controller of controllers) controller.abort();
    for (const response of pending) expect((await response).status).toBe(504);
    const blocked = await changes();
    expect(blocked.status).toBe(503);
    expect(await blocked.json()).toMatchObject({
      payload: { code: "hub-busy" },
    });
    proceed.resolve();
    const deadline = performance.now() + 2_000;
    for (;;) {
      const retried = await changes();
      if (retried.status !== 503) {
        expect(retried.status).toBe(200);
        break;
      }
      if (performance.now() >= deadline)
        throw new Error(
          "Admission permit was not released after work settled.",
        );
      await Bun.sleep(1);
    }
  } finally {
    proceed.resolve();
    database.close();
    rmSync(path, { recursive: true, force: true });
  }
});

test("human tokens are secret-once and the rotation grace can revoke an orphaned replacement", async () => {
  const { path, database, listen, records } = await openFixture();
  const server = listen(database);
  const browser = {
    origin: "https://viewer.invalid",
    "x-jig-csrf": "fixture-csrf",
  };
  const issue = frame("viewer.token.issue", {
    idempotencyKey: "issue-key",
    label: "CLI",
    tokenClass: "human-cli",
    capabilities: ["work.read"],
    repositories: ["sample/widgets"],
    ttlMs: 120_000,
  });
  try {
    const missingCsrf = await post(
      server.url,
      "/feed/tokens/issue",
      issue,
      undefined,
      { origin: browser.origin },
    );
    expect(missingCsrf.status).toBe(403);
    const serviceIssue = await post(
      server.url,
      "/feed/tokens/issue",
      issue,
      tokens.service,
      browser,
    );
    expect(serviceIssue.status).toBe(403);
    const issued = await post(
      server.url,
      "/feed/tokens/issue",
      issue,
      undefined,
      browser,
    );
    expect(issued.status).toBe(200);
    const first = (
      (await issued.json()) as { payload: { token: string; tokenId: string } }
    ).payload;
    expect(records.get(first.tokenId)?.secretHash).toBe(
      await sha256(first.token),
    );
    expect(JSON.stringify([...records.values()])).not.toContain(first.token);
    const repeated = await post(
      server.url,
      "/feed/tokens/issue",
      issue,
      undefined,
      browser,
    );
    expect(repeated.status).toBe(409);
    expect(await repeated.text()).not.toContain(first.token);
    const rotated = await post(
      server.url,
      "/feed/tokens/refresh",
      frame("viewer.token.refresh", {
        tokenId: first.tokenId,
        idempotencyKey: "refresh-key",
        clientCorrelationId: "rotation-01",
      }),
      undefined,
      browser,
    );
    expect(rotated.status).toBe(200);
    const replacement = (
      (await rotated.json()) as { payload: { token: string; tokenId: string } }
    ).payload;
    const listed = await post(
      server.url,
      "/feed/tokens/list",
      frame("viewer.token.list", {}),
      first.token,
    );
    const list = await listed.text();
    expect(listed.status).toBe(200);
    expect(list).toContain("rotation-01");
    expect(list).not.toContain(replacement.token);
    const revoke = await post(
      server.url,
      "/feed/tokens/revoke",
      frame("viewer.token.revoke", {
        tokenId: replacement.tokenId,
        idempotencyKey: "revoke-key",
      }),
      first.token,
    );
    expect(revoke.status).toBe(200);
    for (const token of [first.token, replacement.token]) {
      const response = await post(
        server.url,
        "/feed/hello",
        frame("viewer.hello", { clientKind: "cli", protocolVersions: [1] }),
        token,
      );
      expect(response.status).toBe(401);
    }
  } finally {
    await server.stop(true);
    database.close();
    rmSync(path, { recursive: true, force: true });
  }
});
