// A Hub whose own database is in PostgreSQL: the installed program provisions
// it, serves from it, and tells it from a copy after a stop, a crash and a
// restored database. A recovery is rehearsed before the log hears of it.
import { expect, test } from "bun:test";
import { SQL } from "bun";
import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createSystemClock } from "../../packages/hub/src/adapters/system-clock.ts";
import { recoverAuthority } from "../../packages/hub/src/program/recovery.ts";
import { provisionPostgres } from "../../packages/hub/src/storage/postgres/connection.ts";
import { recoverPostgresStorage } from "../../packages/hub/src/storage/postgres/recovery-store.ts";
import { accepted, grant, instance } from "../design/hub-storage-fixture.ts";
import {
  initial,
  recoveryFixture,
} from "../design/hub-storage-recovery-fixture.ts";
import { withProgram } from "./hub-program-install.ts";
import { sendRequest } from "./hub-server-wire.ts";
import { second } from "./postgres-recovery-hub.ts";
import { disposableDatabase } from "./postgres-test-database.ts";

const address = process.env.JIG_HUB_POSTGRES_TEST_URL;

test.skipIf(!address)(
  "the installed Hub serves from PostgreSQL, goes on after a stop and a crash, and opens a restored database only by restore",
  async () => {
    await withProgram(async ({ config, run, serve }) => {
      await using database = await disposableDatabase(
        address ?? "",
        "storage",
        ["hub_store"],
        "C",
      );
      const name = database.url.pathname.slice(1);
      // The Hub's role owns the database and is no superuser.
      await database.owner.unsafe(`ALTER DATABASE ${name} OWNER TO hub_store`);
      const url = database.login("hub_store").href;
      const directory = join(config.databasePath, "..");
      const databaseUrlFile = join(directory, "database");
      const statePath = join(directory, "state");
      const connectTo = (url: string) =>
        writeFileSync(databaseUrlFile, url, { mode: 0o600 });
      connectTo(url);
      const overrides = {
        databasePath: undefined,
        databaseUrlFile,
        statePath,
        recoveryUrlFile: undefined,
        recoveryOperatorUrlFile: undefined,
        recoveryLogPath: join(directory, "log", "log.sqlite"),
      };
      mkdirSync(join(directory, "log"), { mode: 0o700 });
      const answers = async ({ feed }: { feed: string }) => {
        const reply = await sendRequest(new URL(feed), {
          path: "/ready",
          method: "GET",
        });
        expect(reply.status).toBe(200);
        expect(reply.bytes.toString()).toStartWith("ready");
      };
      const commits = async () => {
        const [row] = await database.owner`SELECT * FROM database_origin`;
        return [Number(row.fence), Number(row.commits)];
      };

      for (const extra of [
        { databasePath: config.databasePath },
        { statePath: undefined },
      ])
        run("provision", { ...overrides, ...extra }, "invalid-configuration");
      run("start", overrides, "unprovisioned-database");
      run("restore", overrides, "unprovisioned-database");
      run("provision", overrides);
      run("provision", overrides);
      run("provision", { ...overrides, instanceId: "other" }, "foreign-");
      await serve(answers, { overrides });
      await serve(answers, { overrides, crash: true });
      expect((await commits())[0]).toBe(3);
      await serve(answers, { overrides });

      const target = join(directory, "backup");
      run("backup", overrides, "PostgreSQL's own tools", [target]);
      run("provision", overrides, "invalid-configuration", ["--schema", "7"]);

      // A copy of the whole database, as a backup of the server gives back.
      const copied = `${name}_copy`;
      await using server = new SQL(address ?? "", { max: 1 });
      await database.owner.close({ timeout: 1 });
      await server.unsafe(
        `CREATE DATABASE ${copied} TEMPLATE ${name} OWNER hub_store`,
      );
      try {
        await serve(answers, { overrides });
        connectTo(url.replace(name, copied));
        run("start", overrides, "restore-required");
        expect(run("restore", overrides)).toContain('"recoveryEpoch":');
        await serve(answers, { overrides, crash: true });
        // After a crash only the Hub's own file tells the database from a copy.
        rmSync(`${statePath}-run`);
        run("start", overrides, "restore-required");
      } finally {
        await server.unsafe(`DROP DATABASE ${copied} WITH (FORCE)`);
      }
    });
  },
  120_000,
);

/** An empty Hub database with the partitions that the log knows. */
async function prepare(
  f: ReturnType<typeof recoveryFixture>,
  { url, owner }: Awaited<ReturnType<typeof disposableDatabase>>,
) {
  await provisionPostgres({ url: url.href, instance, timeoutMs: 5_000 });
  const heads = f.db
    .query<{ p: string; kind: string }, []>("SELECT p,kind FROM partition_head")
    .all();
  for (const { p, kind } of heads)
    await owner`INSERT INTO partition_head VALUES (${p},${kind},0,NULL,NULL) ON CONFLICT DO NOTHING`;
  await owner`UPDATE instance_root SET quarantine_until=1`;
}

test.skipIf(!address)(
  "a recovery is tried and undone first: what it refuses moves no fence and changes no row",
  async () => {
    using f = recoveryFixture();
    await using database = await disposableDatabase(
      address ?? "",
      "storage",
      [],
      "C",
    );
    const url = database.url.href;
    const { owner } = database;
    await prepare(f, database);
    const storage = {
      ...f.config,
      databasePath: join(f.dir, "state"),
      postgres: { url },
    };
    const recover = () =>
      recoverAuthority(
        { log: f.anchor, coordinator: f.anchor },
        storage,
        createSystemClock(),
        "reconcile",
      );
    const fence = async () => {
      const current = await f.anchor.readCoordinator(initial.instanceId);
      return current.ok && current.value.coordinatorFenceToken;
    };
    const rows = async () => [
      await owner`SELECT * FROM partition_head ORDER BY p`,
      await owner`SELECT * FROM access_revision ORDER BY p,subject,grant_rev`,
      await owner`SELECT * FROM recovery_position`,
      await owner`SELECT * FROM database_origin`,
    ];
    {
      using hub = (await recover()).authority;
      expect(await hub.recordDirectoryGrant(grant)).toEqual(accepted);
      // The log takes the second decision, and the database never does.
      await owner`CREATE FUNCTION refused() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$`;
      await owner`CREATE CONSTRAINT TRIGGER refused AFTER UPDATE ON recovery_position DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refused()`;
      expect(await hub.recordDirectoryGrant(second)).toMatchObject({
        code: "recovery-paused",
      });
      await hub.stop();
    }
    const before = await rows();
    const at = await fence();
    // A commit that this trigger would refuse is not tried.
    await expect(recover()).rejects.toThrow("recovery-unsafe");
    expect(await rows()).toEqual(before);
    expect(await fence()).toBe(at);
    await owner`DROP TRIGGER refused ON recovery_position`;
    await owner`DROP FUNCTION refused`;
    // A row that isn't the one the entry changes.
    await owner`UPDATE access_revision SET scope_digest=${"f".repeat(64)}`;
    const damaged = await rows();
    await expect(recover()).rejects.toThrow("recovery-unsafe");
    expect(await rows()).toEqual(damaged);
    expect(await fence()).toBe(at);
    await owner`UPDATE access_revision SET scope_digest=${before[1]?.[0].scope_digest}`;
    expect(await rows()).toEqual(before);

    using hub = (await recover()).authority;
    expect(hub.partitionHead("directory")?.sequence).toBe(2);
    expect(await hub.recordDirectoryGrant(second)).toEqual({
      ok: true,
      changed: false,
    });
    await hub.stop();
  },
  60_000,
);

test.skipIf(!address)(
  "a Hub that can't write down its count decides once more and then waits for its disk",
  async () => {
    using f = recoveryFixture();
    await using database = await disposableDatabase(
      address ?? "",
      "storage",
      [],
      "C",
    );
    const url = database.url.href;
    await prepare(f, database);
    const runPath = join(f.dir, "state");
    const count = `${runPath}-run`;
    const recovered = await recoverPostgresStorage(
      { url, instance, timeoutMs: 5_000, runPath },
      {
        log: f.anchor,
        coordinator: f.anchor,
        expectedFence: initial,
        reason: "reconcile",
        now: () => 200,
      },
    );
    assert(recovered.ok, "expected the Hub");
    using hub = recovered.value;
    const block = () => {
      rmSync(count);
      mkdirSync(count);
    };
    block();
    expect(await hub.recordDirectoryGrant(grant)).toEqual(accepted);
    rmSync(count, { recursive: true });
    expect(await hub.recordDirectoryGrant(second)).toEqual(accepted);
    const [row] =
      await database.owner`SELECT commits::int FROM database_origin`;
    expect(readFileSync(count, "utf8").trim()).toBe(`2 ${row.commits}`);
    block();
    const third = { ...second, revision: 3 };
    expect(await hub.recordDirectoryGrant(third)).toEqual(accepted);
    expect(
      await hub.recordDirectoryGrant({ ...third, revision: 4 }),
    ).toMatchObject({ ok: false, code: "recovery-paused" });
  },
  60_000,
);
