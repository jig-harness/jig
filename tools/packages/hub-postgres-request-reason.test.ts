// The administrator removes the free text of a request's reason for good: no
// listener of the Hub does it, and the installed Hub leaves the text nowhere,
// with its database and its recovery log in files or in PostgreSQL.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { SQL } from "bun";
import {
  copyFileSync,
  existsSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { createSystemClock } from "../../packages/hub/src/adapters/system-clock.ts";
import { readConfig } from "../../packages/hub/src/program/config.ts";
import { connectRecovery } from "../../packages/hub/src/program/recovery.ts";
import { digestBytes } from "../../packages/hub/src/recovery-log/integrity.ts";
import { mountedRoutes } from "../../packages/hub/src/server/routes.ts";
import type { HubListener } from "../../packages/hub/src/server/types.ts";
import type { RecoveredHubStorage } from "../../packages/hub/src/storage/index.ts";
import {
  enrollmentScratch,
  FRONT_SECRET,
  openHub,
} from "./hub-enrollment-fixture.ts";
import {
  provisionAnchor,
  type Program,
  withProgram,
} from "./hub-program-install.ts";
import { disposableDatabase } from "./postgres-test-database.ts";

const digestOf = (text: string) => digestBytes(new TextEncoder().encode(text));

/** A database's own file and its write-ahead log. */
const files = (path: string) =>
  Buffer.concat(
    [path, `${path}-wal`].filter(existsSync).map((file) => readFileSync(file)),
  );

/** Record a hold with its reason, as the feed does for a viewer. */
async function recordHold(
  hub: Pick<RecoveredHubStorage, "decideViewerWork">,
  requestId: string,
  reason: string,
) {
  const recorded = await hub.decideViewerWork(requestId, (rows) => {
    const refusal = rows.record({
      action: "hold",
      principalId: "viewer-human",
      principalKind: "human",
      key: requestId,
      payloadDigest: digestOf(requestId),
      requestId,
      requestRevision: 1,
      workId: "work-7",
      repoId: "sample/widgets",
      attempt: null,
      arguments: {},
      reason,
      outcome: {},
    });
    return { value: refusal, keep: true };
  });
  expect(recorded).toEqual({ ok: true, value: undefined });
}

test("no listener of the Hub that holds a reason shows or removes it", async () => {
  using scratch = enrollmentScratch({ realTime: true });
  await using hub = await openHub(scratch, "hub");
  const viewer = "front:fleetadmin@example.com";
  await hub.admin.allowViewer({
    viewer,
    capabilities: [
      "work.read",
      "health.read",
      "fleet.read",
      "work.operate",
      "fleet.admin",
    ],
    repositories: ["sample/widgets"],
    fleetScope: "all",
    lifetimeMs: 86_400_000,
    actor: "operator",
  });
  const issued = async (tokenClass: "human-cli" | "human-mcp") => {
    const { token } = await hub.admin.issueToken({
      viewer,
      tokenClass,
      label: tokenClass,
      lifetimeMs: 3_600_000,
    });
    return `Bearer ${token}`;
  };
  const callers = [
    {},
    { authorization: await issued("human-cli") },
    { authorization: await issued("human-mcp") },
    {
      "x-jig-front-secret": FRONT_SECRET,
      "x-jig-viewer": "fleetadmin@example.com",
    },
  ];

  const requestId = "hold-in-this-hub";
  const secret = "hold: Ada Lovelace asked for it";
  {
    using db = new Database(hub.config.databasePath);
    db.run(
      "INSERT INTO work_order(p,work_id,target,evidence_rev,evaluation,remaining,eligibility) VALUES ('work','work-7','sample/widgets',42,1,0,'{}')",
    );
  }
  await recordHold(hub.hub, requestId, secret);
  const kept = {
    ok: true,
    value: { state: "recorded", text: secret },
  } as const;
  expect(await hub.hub.readRequestReason(requestId)).toEqual(kept);

  // A listener that joins these has to be looked at here too.
  const listeners = Object.entries(hub.listeners) as [HubListener, URL][];
  expect(listeners.map(([name]) => name).sort()).toEqual([
    "auth",
    "feed",
    "host",
    "webhooks",
  ]);
  const unknown = [
    "/",
    "/reason",
    "/admin/reason",
    "/feed/requests/reason",
    "/feed/requests/reason/remove",
    "/v1/reason",
  ];
  for (const [name, { origin }] of listeners) {
    const routes = mountedRoutes(name);
    expect(routes.length).toBeGreaterThan(0);
    for (const { route } of routes)
      expect(`${route.name} ${"tool" in route ? route.tool : ""}`).not.toMatch(
        /reason/i,
      );
    const ask = async (path: string, method: string, headers: object) => {
      const response = await fetch(`${origin}${path}`, {
        method,
        headers: { "content-type": "application/json", ...headers },
        ...(method === "GET"
          ? {}
          : {
              body: JSON.stringify({
                command: "reason-remove",
                requestId,
                instanceId: hub.config.instance.instanceId,
                actor: "operator",
              }),
            }),
        signal: AbortSignal.timeout(10_000),
      });
      return { status: response.status, text: await response.text() };
    };
    for (const headers of callers) {
      for (const path of unknown) {
        const answer = await ask(path, "POST", headers);
        expect({ name, path, ...answer }).toMatchObject({ status: 404 });
      }
      for (const { path, method } of routes) {
        const answer = await ask(path, method, headers);
        expect(answer.text).not.toContain(secret);
        // Every route wants its own message, and none takes this command.
        if (method !== "GET" && !path.startsWith("/auth/logout"))
          expect(answer.status, `${name} ${path}`).toBeGreaterThanOrEqual(400);
      }
    }
  }
  expect(await hub.hub.readRequestReason(requestId)).toEqual(kept);
  expect(hub.hub.readRequestReasonRemoval(requestId)).toBeUndefined();
}, 30_000);

const address = process.env.JIG_HUB_POSTGRES_TEST_URL;

const ORDER = `INSERT INTO work_order(p,work_id,target,evidence_rev,evaluation,remaining,eligibility)
  VALUES ('work','work-7','sample/widgets',42,1,0,'{}')`;

/** Where one walk keeps the Hub's database, and how an older copy of it comes
 * back. */
interface Kept {
  readonly overrides: object;
  /** Give the Hub the work that a request can hold. */
  order(): Promise<void>;
  copy(): Promise<void>;
  putBack(): Promise<void>;
  /** Everything the database holds, as bytes. */
  stored(): Promise<Buffer>;
}

function inSqlite({ config: { databasePath }, run }: Program, log: object) {
  const backup = `${databasePath}.older`;
  return {
    overrides: log,
    async order() {
      using db = new Database(databasePath);
      db.run(ORDER);
    },
    async copy() {
      run("backup", log, undefined, [backup]);
    },
    async putBack() {
      for (const suffix of ["", "-wal", "-shm"])
        rmSync(databasePath + suffix, { force: true });
      copyFileSync(backup, databasePath);
    },
    stored: async () => files(databasePath),
  } satisfies Kept;
}

type OwnDatabase = Awaited<ReturnType<typeof disposableDatabase>>;

async function inPostgres(
  { cwd }: Program,
  { url, owner, login }: OwnDatabase,
  log: object,
) {
  const name = url.pathname.slice(1);
  const older = `${name}_older`;
  const databaseUrlFile = join(cwd, "database");
  const at = (database: string) => {
    const own = login("hub_store");
    own.pathname = `/${database}`;
    writeFileSync(databaseUrlFile, own.href, { mode: 0o600 });
  };
  await owner.unsafe(`ALTER DATABASE ${name} OWNER TO hub_store`);
  await owner.close({ timeout: 1 });
  at(name);
  let current = name;
  const query = async (database: string, text: string) => {
    const from = new URL(url);
    from.pathname = `/${database}`;
    await using sql = new SQL(from, { max: 1 });
    return await sql.unsafe(text);
  };
  return {
    overrides: {
      ...log,
      databasePath: undefined,
      databaseUrlFile,
      statePath: join(cwd, "state"),
    },
    order: async () => void (await query(name, ORDER)),
    copy: async () =>
      void (await query(
        "jig_hub_test",
        `CREATE DATABASE ${older} TEMPLATE ${name} OWNER hub_store`,
      )),
    async putBack() {
      at(older);
      current = older;
    },
    async stored() {
      const tables: { name: string }[] = await query(
        current,
        "SELECT relname::text AS name FROM pg_class WHERE relkind='r' AND relnamespace='public'::regnamespace",
      );
      const rows = [];
      for (const { name: table } of tables)
        rows.push(await query(current, `SELECT t::text FROM "${table}" AS t`));
      expect(rows.length).toBeGreaterThan(10);
      return Buffer.from(JSON.stringify(rows));
    },
    drop: async () =>
      void (await query(
        "jig_hub_test",
        `DROP DATABASE IF EXISTS ${older} WITH (FORCE)`,
      )),
  } satisfies Kept & { drop(): Promise<void> };
}

/** Remove a reason with the installed programs, and look for its text wherever
 * a Hub keeps something: while it serves, after a stop, after an older database
 * came back and after a crash. `evidence` is what the independent log holds. */
async function walkRemoval(
  { cwd, run, serve, enrollment }: Program,
  { overrides, order, copy, putBack, stored }: Kept,
  evidence: () => Promise<readonly Buffer[]>,
) {
  const actor = userInfo().username;
  const [first, second] = [
    { id: "hold-first", text: "hold: Ada Lovelace wants to read it first" },
    { id: "hold-second", text: "hold: Grace Hopper found it in the log" },
  ] as const;
  const holding = async (text: string) =>
    (await evidence()).map((bytes) => bytes.includes(text));
  const every = (is: boolean, of: readonly boolean[]) =>
    expect(of).toEqual(of.map(() => is));
  const line = (target: string, outcome: string) => ({
    level: "info",
    event: "hub.administration",
    fields: { action: "request-reason-remove", actor, target, outcome },
  });
  const audited = (rows: Awaited<ReturnType<typeof serve>>) =>
    rows.filter(({ event }) => event === "hub.administration");

  run("provision", overrides);
  await order();
  {
    const { recovery, storage } = readConfig(join(cwd, "config.json"), "start");
    await using opened = await connectRecovery(
      recovery,
      storage,
      createSystemClock(),
      { log: () => undefined },
    );
    for (const { id, text } of [first, second])
      await recordHold(opened.authority, id, text);
    await opened.authority.stop();
  }
  await copy();
  every(true, await holding(first.text));

  let removed: object = {};
  const rows = await serve(
    async ({ host }) => {
      const { administer } = enrollment(host);
      expect(await administer(["reason", "show", first.id])).toMatchObject({
        state: "recorded",
        text: first.text,
      });
      removed = await administer(["reason", "remove", first.id]);
      expect(removed).toMatchObject({
        state: "removed",
        alreadyRemoved: false,
        removedBy: actor,
      });
      // Gone before the Hub says so, and not only at its next start.
      every(false, await holding(first.text));
      every(true, await holding(second.text));
      expect(await administer(["reason", "remove", first.id])).toEqual({
        ...removed,
        alreadyRemoved: true,
      });
    },
    { overrides },
  );
  expect(audited(rows)).toEqual([
    expect.objectContaining(line(first.id, "removed")),
    expect.objectContaining(line(first.id, "already-removed")),
  ]);
  expect(JSON.stringify(rows)).not.toContain("Lovelace");

  await putBack();
  run("start", overrides, "restore-required");
  expect(run("restore", overrides)).toContain('"recoveryEpoch":1');
  every(false, await holding(first.text));
  const { alreadyRemoved: _, ...shown } = removed as Record<string, unknown>;
  // The restored Hub is in quarantine, and a crash follows the second removal.
  const crashed = await serve(
    async ({ host }) => {
      const { administer } = enrollment(host);
      expect(await administer(["reason", "show", first.id])).toEqual(shown);
      expect(await administer(["reason", "remove", second.id])).toMatchObject({
        state: "removed",
        alreadyRemoved: false,
      });
      every(false, await holding(second.text));
    },
    { overrides, crash: true },
  );
  expect(audited(crashed)).toEqual([
    expect.objectContaining(line(second.id, "removed")),
  ]);
  await serve(
    async ({ host }) => {
      const { administer } = enrollment(host);
      expect(await administer(["reason", "show", first.id])).toEqual(shown);
      expect(await administer(["reason", "show", second.id])).toMatchObject({
        state: "removed",
        removedBy: actor,
      });
    },
    { overrides },
  );
  const database = await stored();
  for (const { id, text } of [first, second]) {
    every(false, await holding(text));
    expect(database.includes(text)).toBe(false);
    expect(database.includes(id)).toBe(true);
  }
}

/** The recovery log in a file with a copy, and the bytes of both. */
function logInFiles({ cwd }: Program) {
  const recoveryLogPath = join(cwd, "log.sqlite");
  const recoveryCopyPath = join(cwd, "copy.sqlite");
  return {
    log: {
      recoveryLogPath,
      recoveryCopyPath,
      recoveryUrlFile: undefined,
      recoveryOperatorUrlFile: undefined,
    },
    evidence: async () => [recoveryLogPath, recoveryCopyPath].map(files),
  };
}

test("the installed Hub logs who removed a reason, and the text leaves the log, its copy and every restore", async () => {
  await withProgram(async (program) => {
    const { log, evidence } = logInFiles(program);
    await walkRemoval(program, inSqlite(program, log), evidence);
  });
}, 90_000);

test.skipIf(!address)(
  "the installed Hub removes a reason for good with its database in PostgreSQL",
  async () => {
    await withProgram(async (program) => {
      const { log, evidence } = logInFiles(program);
      await using database = await disposableDatabase(
        address ?? "",
        "storage",
        ["hub_store"],
        "C",
      );
      const kept = await inPostgres(program, database, log);
      try {
        await walkRemoval(program, kept, evidence);
      } finally {
        await kept.drop();
      }
    });
  },
  90_000,
);

test.skipIf(!address)(
  "the installed Hub removes a reason for good from a recovery log in PostgreSQL",
  async () => {
    await withProgram(async (program) => {
      const { config } = program;
      await using anchor = await provisionAnchor(address ?? "");
      writeFileSync(config.recoveryUrlFile, anchor.writer);
      writeFileSync(config.recoveryOperatorUrlFile, anchor.operator);
      await using owner = new SQL(anchor.owner, { max: 1 });
      const evidence = async () => {
        const rows = await owner`SELECT bytes FROM public.recovery_evidence`;
        return [
          Buffer.concat(rows.map(({ bytes }: { bytes: Buffer }) => bytes)),
        ];
      };
      await walkRemoval(program, inSqlite(program, {}), evidence);
    });
  },
  90_000,
);
