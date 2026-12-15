/** A hub store with enrolled hosts and their reports, for the source feed's tests. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakePorts } from "../../core/__tests__/fake-ports.ts";
import { feedRoute } from "../../core/feed-routes.ts";
import { evaluateHealth } from "../../core/health.ts";
import { loadIdentity } from "../../core/host-enrollment.ts";
import {
  approveJoin,
  openJoin,
  redeemJoin,
  writeReport,
} from "../../core/host-operations.ts";
import { metricWindows } from "../../core/metric-windows.ts";
import { DIRECTORY_PARTITION, hostPartition } from "../../core/partitions.ts";
import { runUnit } from "../../core/unit.ts";
import { createStorage } from "../../storage/storage.ts";
import { DATABASE_FILE } from "../backup.ts";
import { openHubSqlite } from "../sqlite.ts";

/** The Jig release every enrolled host of the fixture runs. */
export const HOST_VERSION = "0.397.1";

/** Enrols `host` for `repositories`, as an approved join does. */
export async function enrollHost(
  storage: ReturnType<typeof createStorage>,
  host: string,
  name: string,
  repositories: string[],
  now: number,
) {
  const ports = { ...fakePorts(), storage, clock: { now: () => now } };
  const code = `AB${host.slice(0, 6).toUpperCase()}`
    .replace(/[^A-Z2-9]/g, "A")
    .slice(0, 8);
  await runUnit(
    ports,
    { name: "test:enroll", timeoutMs: 5_000 },
    async (ctx) => {
      const id = await loadIdentity(storage, ctx);
      if (!id.ok) return id;
      const req = {
        name,
        user: "runner",
        machineId: `m-${host}`,
        version: HOST_VERSION,
        releaseAt: now,
        publicKey: `pk-${host}`,
        repositories,
        queues: [],
      };
      const opened = await storage.run(ctx, DIRECTORY_PARTITION, openJoin, {
        code,
        pollHash: `poll-${host}`,
        address: "127.0.0.1",
        request: req,
        expiresAt: now + 600_000,
      });
      if (!opened.ok) return opened;
      const grantToken = `grant-${host}`;
      const approved = await storage.run(
        ctx,
        DIRECTORY_PARTITION,
        approveJoin,
        {
          code,
          now,
          actor: "admin",
          grant: grantToken,
          refused: false,
          scope: { repositories, queues: [] },
          fingerprint: id.value.fingerprint,
        },
      );
      if (!approved.ok) return approved;
      return storage.run(ctx, DIRECTORY_PARTITION, redeemJoin, {
        code,
        now,
        grant: grantToken,
        host,
        request: req,
        scope: { repositories, queues: [] },
        credentialHash: `cred-${host}`,
        watchHash: `watch-${host}`,
        expiresAt: now + 90 * 86_400_000,
      });
    },
  );
}

/** One record a host reports. */
export interface FeedReport {
  repository: string;
  kind: string;
  key: string;
  generation: number;
  revision: number;
  body: object;
}

/** What one feed call answered. */
interface FeedAnswer {
  status: number;
  text: string;
  value: unknown;
}

export interface FeedHub {
  report(host: string, records: readonly FeedReport[]): Promise<void>;
  /** One call as `owner`, granted every repository, or as `guest`, granted `acme/alpha`. */
  feed(
    viewer: "owner" | "guest",
    op: string,
    params?: object,
  ): Promise<FeedAnswer>;
  close(): void;
}

/** A hub at `now` with `hosts` enrolled, its feed read by two viewers. */
export async function feedHub(
  now: number,
  hosts: ReadonlyArray<{ host: string; name: string; repositories: string[] }>,
): Promise<FeedHub> {
  const dir = mkdtempSync(join(tmpdir(), "jig-feed-scope-"));
  const sqlite = openHubSqlite(join(dir, DATABASE_FILE));
  if (!sqlite.ok) throw new Error(sqlite.failure.reason);
  const storage = createStorage(sqlite.value.db, sqlite.value);
  const ports = { ...fakePorts(), storage, clock: { now: () => now } };
  for (const { host, name, repositories } of hosts)
    await enrollHost(storage, host, name, repositories, now);
  const handler = feedRoute({
    ports,
    grants: [
      { viewer: "owner@example.com", repositories: "all" },
      { viewer: "guest@example.com", repositories: ["acme/alpha"] },
    ],
    version: "0.1.0",
    health: () =>
      evaluateHealth({
        now,
        since: now - 60_000,
        jobs: [],
        hosts: hosts.map(({ host }) => ({
          host,
          lastReportAt: now,
          cadenceMs: 120_000,
          graceMs: 60_000,
        })),
        sources: [{ source: "github", lastAt: now }],
        sinks: [],
        windows: metricWindows(() => now),
        budgets: [],
        spend: [],
        walks: [],
      }),
  });
  return {
    async report(host, records) {
      const written = await runUnit(
        ports,
        { name: "seed", timeoutMs: 5_000 },
        (ctx) =>
          storage.run(ctx, hostPartition(host), writeReport, {
            incarnation: "inc-1",
            now,
            records,
          }),
      );
      if (!written.ok) throw new Error(written.failure.reason);
    },
    async feed(viewer, op, params = {}) {
      const answer = await runUnit(
        ports,
        { name: "feed", timeoutMs: 5_000 },
        (ctx) =>
          handler(ctx, {
            method: "POST",
            path: "/feed",
            query: {},
            credential: null,
            signatureHeaders: {},
            viewer: `${viewer}@example.com`,
            body: new TextEncoder().encode(JSON.stringify({ op, params })),
            receivedAt: now,
          }),
      );
      if (!answer.ok) throw new Error(answer.failure.reason);
      return {
        status: answer.value.status,
        text: answer.value.body,
        value: (JSON.parse(answer.value.body) as { value: unknown }).value,
      };
    },
    close() {
      sqlite.value.close();
      rmSync(dir, { recursive: true });
    },
  };
}
