import { strict as assert } from "node:assert";
import { createRecoveredViewerWorkStore } from "../../packages/hub/src/adapters/viewer/recovered-work-store.ts";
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
  AppendRecoveryEntry,
  HostedRecoveryLog,
} from "../../packages/hub/src/recovery-log/port.ts";
import {
  recoverHubStorage,
  type RecoveredHubStorage,
} from "../../packages/hub/src/storage/index.ts";
import { createPrivateViewerFeed } from "../../packages/hub/src/viewer/http.ts";
import {
  initial,
  recoveryFixture,
} from "../design/hub-storage-recovery-fixture.ts";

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
      grantOf: () => grant,
      markOfTopic: () => undefined,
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
      revoke: (tokenId, time) => {
        for (
          let record = records.get(tokenId);
          record && owns(record);
          record = records.get(record.predecessorId ?? "")
        )
          if (record.revokedAtMs === null)
            records.set(record.tokenId, { ...record, revokedAtMs: time });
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
        ? succeed({ token, grant, visibleHostIds: [] })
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
    grantRevision: () => grants.get(human)?.grantRevision ?? 0,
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

const workIds = ["work-7", "work-order"];

export async function openFixture(
  options: {
    dropAppendConfirmation?: boolean;
    cliRepositories?: string[];
    initialRepositories?: string[];
    extraViewers?: number;
    /** The Hub clock of the recovered storage. */
    hubNow?: () => number;
    /** Runs while a decision waits for the reply to its append. */
    onAppend?: () => void;
    /** Receives the storage failures the Hub's operator sees. */
    onFailure?: (failure: unknown) => void;
    holdChanges?: { entered: () => void; proceed: Promise<void> };
    changesFailure?: { entered: () => void; failure: Promise<unknown> };
    onDefect?: (event: { traceId: string; category: string }) => void;
  } = {},
) {
  const f = recoveryFixture();
  f.db.run(
    "INSERT INTO work_order(p,work_id,target,evidence_rev,evaluation,next_due,remaining,eligibility) VALUES ('work','work-7','sample/widgets',42,1,NULL,0,'{}')",
  );
  f.db.run(
    "INSERT INTO attempt(p,work_id,attempt_no,host_id,boot,generation,lease_id,expires_ms,terminal,granted_ms) VALUES ('work','work-7',1,'runner','boot',1,'viewer-lease',2,'failed',1)",
  );
  const {
    directory,
    records,
    grantRevision,
    holdNextWrite,
    replaceRepositories,
  } = await viewerDirectory(options);
  const tokenPageKey = await crypto.subtle.generateKey(
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  const hubNow = options.hubNow ?? (() => now);
  const entries: AppendRecoveryEntry[] = [];
  const log: HostedRecoveryLog = {
    ...f.anchor,
    async append(entry) {
      const confirmed = await f.anchor.append(entry);
      entries.push(entry);
      options.onAppend?.();
      return options.dropAppendConfirmation && confirmed.ok
        ? { ok: false, code: "unavailable" }
        : confirmed;
    },
  };
  async function open(
    expectedFence: typeof initial,
    reason: "reconcile" | "restore",
    databasePath = f.config.databasePath,
  ) {
    const opened = await recoverHubStorage(
      { ...f.config, databasePath },
      {
        log,
        coordinator: f.anchor,
        expectedFence,
        reason,
        now: hubNow,
        ...(options.onFailure ? { onFailure: options.onFailure } : {}),
      },
    );
    if (!opened.ok) assert.fail(opened.code);
    return opened.value;
  }
  let hub: RecoveredHubStorage = await open(initial, "reconcile");
  const workStore = () =>
    createRecoveredViewerWorkStore({
      storage: hub,
      verifyAccess(access) {
        return access.repositories.includes("sample/widgets")
          ? succeed(undefined)
          : refuse("outside-scope", "No work grant.");
      },
      repositoryOf: (workId) =>
        workIds.includes(workId) ? "sample/widgets" : undefined,
    });
  let store = workStore();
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
  const handler = (onDefect = options.onDefect) =>
    createPrivateViewerFeed({
      instanceId: "sample",
      directory,
      tokenPageKey,
      projection,
      requests: {
        write: (...input) => store.write(...input),
        findRequest: (...input) => store.findRequest(...input),
      },
      nowMs: () => now,
      ...(onDefect === undefined ? {} : { onDefect }),
      async browserTokenSession(request, write) {
        if (
          write &&
          (request.headers.get("origin") !== "https://viewer.invalid" ||
            request.headers.get("x-jig-csrf") !== "fixture-csrf")
        )
          return refuse("csrf-failed", "Invalid proof.");
        return succeed({
          principalId: human,
          grantRevision: grantRevision(),
          authenticatedAtMs: now,
        });
      },
    });
  const listen = () =>
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: handler(),
    });
  return {
    db: f.db,
    anchor: f.anchor,
    config: f.config,
    dir: f.dir,
    listen,
    entries,
    poll,
    cancelled,
    records,
    holdNextWrite,
    replaceRepositories,
    handler,
    hub: () => hub,
    /** Close the storage and open it again, as the next start of the Hub does. */
    async reopen(
      reason: "reconcile" | "restore" = "reconcile",
      databasePath?: string,
    ) {
      hub[Symbol.dispose]();
      const fence = await f.anchor.readCoordinator(initial.instanceId);
      if (!fence.ok) assert.fail(fence.code);
      hub = await open(fence.value, reason, databasePath);
      store = workStore();
      return hub;
    },
    close() {
      hub[Symbol.dispose]();
      f[Symbol.dispose]();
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
  attempt: 1,
  expectedEvidenceRevision: 42,
  idempotencyKey: "retry-work-7",
};

/** Call one operator request route of a feed handler. */
export async function send(
  fetch: (request: Request) => Response | Promise<Response>,
  route: "retry" | "hold" | "release" | "stop" | "show",
  payload: object,
  token = tokens.cli,
) {
  const kind = route === "show" ? "request.show" : `work.${route}`;
  const response = await fetch(
    new Request(
      `https://viewer.invalid/feed/requests/${route === "show" ? "show" : route}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(frame(kind, payload)),
      },
    ),
  );
  return {
    status: response.status,
    body: (await response.json()) as {
      payload: Record<string, unknown> & { requestId: string; code: string };
    },
  };
}
