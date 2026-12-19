import { expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

const now = 1_800_000_000_000;
const human = "viewer-human";
const service = "viewer-service";
export const tokens = {
  cli: "fixture-cli",
  mcp: "fixture-mcp",
  service: "fixture-service",
};

/** Bearer secret of the nth extra viewer opened with `extraViewers`. */
export const extraToken = (index: number) => `fixture-extra-${index}`;

async function viewerDirectory(options: {
  cliRepositories?: string[];
  initialRepositories?: string[];
  extraViewers?: number;
}) {
  const grants = new Map<string, LiveViewerGrant>();
  const records = new Map<string, ViewerTokenRecord>();
  const subscriptions = new Map<string, Set<() => void>>();
  const spent = new Set<string>();
  const channels: [string, string, string, string][] = [
    ...Object.entries(tokens).map(
      ([channel, raw], index): [string, string, string, string] => [
        channel,
        raw,
        channel === "service" ? service : human,
        String(index + 1).repeat(32),
      ],
    ),
    ...Array.from(
      { length: options.extraViewers ?? 0 },
      (_, index): [string, string, string, string] => [
        "cli",
        extraToken(index),
        `viewer-extra-${index}`,
        `e${index.toString(16).padStart(31, "0")}`,
      ],
    ),
  ];
  for (const [channel, raw, principalId, tokenId] of channels) {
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

export async function waitUntil(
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

export async function openFixture(
  options: {
    dropAppendConfirmation?: boolean;
    cliRepositories?: string[];
    initialRepositories?: string[];
    extraViewers?: number;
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

export function post(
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

export const frame = (kind: string, payload: object) => ({
  kind,
  v: 1,
  id: "fixture",
  payload,
});
export const rpc = (method: string, params?: object) => ({
  jsonrpc: "2.0",
  id: 1,
  method,
  params,
});
export const tool = (name: string, args: object) =>
  rpc("tools/call", { name, arguments: args });
export const retry = {
  workId: "work-7",
  expectedEvidenceRevision: 42,
  idempotencyKey: "retry-work-7",
};
