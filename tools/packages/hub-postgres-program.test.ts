// A Hub whose own database is in PostgreSQL: the installed program provisions
// it, serves from it, and tells it from a copy after a stop, a crash and a
// restored database. A recovery is rehearsed before the log hears of it.
import { expect, test } from "bun:test";
import { SQL } from "bun";
import { strict as assert } from "node:assert";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createSystemClock } from "../../packages/hub/src/adapters/system-clock.ts";
import { recoverAuthority } from "../../packages/hub/src/program/recovery.ts";
import { provisionPostgres } from "../../packages/hub/src/storage/postgres/connection.ts";
import {
  migratePostgresHub,
  requirePostgresHub,
} from "../../packages/hub/src/storage/postgres/schema.ts";
import { DatabaseServing } from "../../packages/hub/src/storage/program.ts";
import { HUB_SCHEMA_VERSION } from "../../packages/hub/src/storage/version.ts";
import { recoverPostgresStorage } from "../../packages/hub/src/storage/postgres/recovery-store.ts";
import { accepted, grant, instance } from "../design/hub-storage-fixture.ts";
import {
  initial,
  recoveryFixture,
} from "../design/hub-storage-recovery-fixture.ts";
import {
  expectUnaskedSocket,
  holdLog,
  withProgram,
} from "./hub-program-install.ts";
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

test.skipIf(!address)(
  "installed Hub provision on PostgreSQL leaves an already-current serving Hub alone, refuses a schema upgrade while a Hub session is live, and upgrades after SIGKILL",
  async () => {
    await withProgram(async ({ config, run, serve }) => {
      await using database = await disposableDatabase(
        address ?? "",
        "storage",
        ["hub_store"],
        "C",
      );
      const name = database.url.pathname.slice(1);
      await database.owner.unsafe(`ALTER DATABASE ${name} OWNER TO hub_store`);
      const url = database.login("hub_store").href;
      const directory = join(config.databasePath, "..");
      const databaseUrlFile = join(directory, "database-serving");
      writeFileSync(databaseUrlFile, url, { mode: 0o600 });
      mkdirSync(join(directory, "log-serving"), { mode: 0o700 });
      const overrides = {
        databasePath: undefined,
        databaseUrlFile,
        statePath: join(directory, "state-serving"),
        recoveryUrlFile: undefined,
        recoveryOperatorUrlFile: undefined,
        recoveryLogPath: join(directory, "log-serving", "log.sqlite"),
      };
      // Already at the current schema: provision succeeds while the Hub serves.
      run("provision", overrides);
      await serve(
        async () => {
          run("provision", overrides);
        },
        { overrides },
      );

      // Fresh schema-13 database owned by hub_store with a live serving session.
      await using older = await disposableDatabase(
        address ?? "",
        "storage",
        ["hub_store"],
        "C",
      );
      const olderName = older.url.pathname.slice(1);
      await older.owner.unsafe(
        `ALTER DATABASE ${olderName} OWNER TO hub_store`,
      );
      const olderUrl = older.login("hub_store").href;
      const olderSql = new SQL(olderUrl, { max: 1 });
      try {
        await migratePostgresHub(olderSql, { target: 13 });
        await olderSql`INSERT INTO instance_root VALUES (1,${config.instanceId},${config.generation},${config.expectedManifestDigest},0)`;
        await olderSql`INSERT INTO partition_head VALUES ('directory','directory',0,NULL,NULL),('work','work',0,NULL,NULL)`;
      } finally {
        await olderSql.close({ timeout: 1 });
      }
      const olderUrlFile = join(directory, "database-older");
      writeFileSync(olderUrlFile, olderUrl, { mode: 0o600 });
      mkdirSync(join(directory, "log-older"), { mode: 0o700 });
      const olderOverrides = {
        ...overrides,
        databaseUrlFile: olderUrlFile,
        statePath: join(directory, "state-older"),
        recoveryLogPath: join(directory, "log-older", "log.sqlite"),
      };
      const holder = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          "-e",
          `import { SQL } from "bun";
           const sql = new SQL(${JSON.stringify(olderUrl)}, { max: 1 });
           const conn = await sql.reserve();
           await conn.unsafe("CREATE TEMP TABLE recovery_changes (serial BIGINT GENERATED ALWAYS AS IDENTITY, table_name TEXT, before_row TEXT, after_row TEXT) ON COMMIT DELETE ROWS");
           console.log("held");
           setInterval(() => conn, 60_000);`,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      try {
        const reader = holder.stdout.getReader();
        const { value } = await reader.read();
        reader.releaseLock();
        expect(new TextDecoder().decode(value)).toContain("held");

        const refusal = run("provision", olderOverrides, "storage-unavailable");
        expect(refusal).toContain("nothing was changed");
        expect(refusal).toContain("Stop the Hub");
        expect(refusal).toContain("25 seconds");
        expect(refusal).toContain("main.js provision <configuration>");
        const [verBefore] =
          await older.owner`SELECT version FROM hub_schema WHERE singleton=1`;
        expect(Number(verBefore.version)).toBe(13);

        // SIGKILL drops the TCP connection; PostgreSQL tears down the backend and recovery_changes.
        holder.kill("SIGKILL");
        await holder.exited;
      } finally {
        holder.kill("SIGKILL");
        await holder.exited;
      }
      run("provision", olderOverrides);
      const [verAfter] =
        await older.owner`SELECT version FROM hub_schema WHERE singleton=1`;
      expect(Number(verAfter.version)).toBe(HUB_SCHEMA_VERSION);
    });
  },
  90_000,
);

test.skipIf(!address)(
  "PostgreSQL refuses upgrades while a serving Hub holds recovery_changes, decisions lock, or table lock, holds locks until commit, and allows read-only provision at current version",
  async () => {
    const earlierLibraryMark = `Jig Hub ${"0".repeat(64)}`;
    await using database = await disposableDatabase(
      address ?? "",
      "storage",
      ["hub_store"],
      "C",
    );
    const dbName = database.url.pathname.slice(1);
    await database.owner.unsafe(`ALTER DATABASE ${dbName} OWNER TO hub_store`);
    const hubUrl = database.login("hub_store").href;
    const hubSql = new SQL(hubUrl, { max: 1 });
    const serving = new SQL(hubUrl, { max: 1 });
    try {
      await migratePostgresHub(hubSql, { target: 13 });
      const version = async (
        conn: { unsafe: SQL["unsafe"] } = database.owner,
      ) =>
        Number(
          (await conn.unsafe("SELECT version FROM hub_schema"))[0].version,
        );

      const pidOf = async (session: { unsafe: SQL["unsafe"] }) =>
        Number((await session.unsafe("SELECT pg_backend_pid() AS pid"))[0].pid);
      /** The server ends a closed session a moment after its client. */
      const ended = async (pid: number) => {
        while (
          (
            await database.owner`SELECT 1 FROM pg_stat_activity WHERE pid=${pid}`
          ).length
        )
          await Bun.sleep(10);
      };

      // 1. Live session holding TEMP TABLE recovery_changes (exact serving Hub state).
      const reserved = await serving.reserve();
      const servingPid = await pidOf(reserved);
      try {
        await reserved.unsafe(
          "CREATE TEMP TABLE recovery_changes (serial BIGINT GENERATED ALWAYS AS IDENTITY, table_name TEXT, before_row TEXT, after_row TEXT) ON COMMIT DELETE ROWS",
        );
        const refused = await migratePostgresHub(hubSql).then(
          () => "upgraded",
          (error: unknown) => error,
        );
        expect(refused).toBeInstanceOf(DatabaseServing);
        expect((refused as DatabaseServing).engine).toBe("postgres");
        expect(await version()).toBe(13);
      } finally {
        await reserved.close({ timeout: 0 });
      }
      await ended(servingPid);

      // 2. Session holding jig-hub-decisions (e.g. starting/recovering Hub before capture()).
      await database.owner.begin(async (tx) => {
        await tx`SELECT pg_advisory_xact_lock(hashtext('jig-hub-decisions'))`;
        const refused = await migratePostgresHub(hubSql).then(
          () => "upgraded",
          (error: unknown) => error,
        );
        expect(refused).toBeInstanceOf(DatabaseServing);
        expect(await version(tx)).toBe(13);
      });

      // 3. Session reading hub_schema (e.g. requirePostgresHub) blocks NOWAIT lock immediately.
      await database.owner.begin(async (tx) => {
        await tx`SELECT version FROM hub_schema`;
        const refused = await migratePostgresHub(hubSql).then(
          () => "upgraded",
          (error: unknown) => error,
        );
        expect(refused).toBeInstanceOf(DatabaseServing);
        expect(await version(tx)).toBe(13);
      });

      // 4. Holding locks across the upgrade prevents a Hub starting between look and commit.
      await migratePostgresHub(hubSql, {
        beforeCommit: async () => {
          const [adv] =
            await database.owner`SELECT pg_try_advisory_xact_lock(hashtext('jig-hub-decisions')) AS ok`;
          expect(adv.ok).toBe(false);
          const locked = await database.owner
            .begin(async (tx) => {
              await tx.unsafe(
                "LOCK TABLE hub_schema IN ACCESS SHARE MODE NOWAIT",
              );
              return "acquired";
            })
            .catch((error: { errno?: unknown }) => String(error.errno));
          expect(locked).toBe("55P03");
        },
      });
      expect(await version()).toBe(HUB_SCHEMA_VERSION);

      // 5. Already at current version: provision succeeds while a Hub serves,
      //    but refuses if hub_functions would have to be replaced.
      const servingCurrent = new SQL(hubUrl, { max: 1 });
      const live = await servingCurrent.reserve();
      const livePid = await pidOf(live);
      try {
        await live.unsafe(
          "CREATE TEMP TABLE recovery_changes (serial BIGINT GENERATED ALWAYS AS IDENTITY, table_name TEXT, before_row TEXT, after_row TEXT) ON COMMIT DELETE ROWS",
        );
        await migratePostgresHub(hubSql);
        await database.owner.unsafe(
          `COMMENT ON SCHEMA hub_functions IS '${earlierLibraryMark}'`,
        );
        const refusedLib = await migratePostgresHub(hubSql).then(
          () => "upgraded",
          (error: unknown) => error,
        );
        expect(refusedLib).toBeInstanceOf(DatabaseServing);
      } finally {
        await live.close({ timeout: 0 });
        await servingCurrent.close({ timeout: 1 });
      }
      await ended(livePid);
      // Once the serving session ends, hub_functions upgrades cleanly.
      await migratePostgresHub(hubSql);
      await requirePostgresHub(hubSql);
    } finally {
      await serving.close({ timeout: 1 });
      await hubSql.close({ timeout: 1 });
    }
  },
  60_000,
);

test.skipIf(!address)(
  "provision sees a Hub of this machine without a database session, and refuses before it changes anything",
  async () => {
    await withProgram(async ({ config, run, serve }) => {
      await using database = await disposableDatabase(
        address ?? "",
        "storage",
        ["hub_store"],
        "C",
      );
      const { owner } = database;
      const name = database.url.pathname.slice(1);
      await owner.unsafe(`ALTER DATABASE ${name} OWNER TO hub_store`);
      const directory = join(config.databasePath, "..");
      const databaseUrlFile = join(directory, "database-away");
      writeFileSync(databaseUrlFile, database.login("hub_store").href, {
        mode: 0o600,
      });
      mkdirSync(join(directory, "log-away"), { mode: 0o700 });
      mkdirSync(join(directory, "place"), { mode: 0o700 });
      const statePath = join(directory, "place", "state-away");
      const recoveryLogPath = join(directory, "log-away", "log.sqlite");
      const overrides = {
        databasePath: undefined,
        databaseUrlFile,
        statePath,
        recoveryUrlFile: undefined,
        recoveryOperatorUrlFile: undefined,
        recoveryLogPath,
      };
      // Functions of an earlier release need an upgrade, as an earlier schema.
      const mark = `Jig Hub ${"0".repeat(64)}`;
      const markEarlier = () =>
        owner.unsafe(`COMMENT ON SCHEMA hub_functions IS '${mark}'`);
      const isEarlier = async () => {
        const [row] =
          await owner`SELECT obj_description('hub_functions'::regnamespace,'pg_namespace') AS mark`;
        return row.mark === mark;
      };
      const endSessions = () =>
        owner`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
          WHERE datname=current_database() AND usename='hub_store'`;
      const refusedUnchanged = async (code: string) => {
        const refusal = run("provision", overrides, code);
        expect(await isEarlier()).toBe(true);
        return refusal;
      };

      run("provision", overrides);
      await serve(
        async () => {
          await markEarlier();
          await endSessions();
          const refusal = await refusedUnchanged("storage-unavailable");
          expect(refusal).toContain("a Hub is running");
          expect(refusal).toContain("nothing was changed");
          expect(refusal).toContain("on another machine");
          if (process.getuid?.() === 0) return;
          // A folder above that shuts this account out hides no Hub.
          chmodSync(join(directory, "place"), 0);
          try {
            const unseen = await refusedUnchanged("storage-unavailable");
            expect(unseen).toContain(`${statePath}.admin: `);
            expect(unseen).toContain("(EACCES), so nothing was changed");
            expect(unseen).toContain("enter every folder above it");
          } finally {
            chmodSync(join(directory, "place"), 0o700);
          }
        },
        { overrides, crash: true },
      );
      // The socket file that the killed Hub left refuses nobody, unless this
      // account may not ask it. Root may ask every file.
      expect(readdirSync(`${statePath}.admin`)).toHaveLength(1);
      if (process.getuid?.() !== 0) {
        expectUnaskedSocket(`${statePath}.admin`, () =>
          run("provision", overrides, "storage-unavailable"),
        );
        expect(await isEarlier()).toBe(true);
      }
      const upgraded = run("provision", overrides);
      expect(await isEarlier()).toBe(false);
      expect(upgraded).toContain("on another machine");

      // A Hub that starts opens its log before it has a socket or a session.
      await markEarlier();
      for (const begin of ["", 'db.run("BEGIN IMMEDIATE");']) {
        await using _holder = await holdLog(recoveryLogPath, begin);
        await refusedUnchanged("log-busy");
      }
      run("provision", overrides);
      expect(await isEarlier()).toBe(false);

      await markEarlier();
      renameSync(recoveryLogPath, `${recoveryLogPath}-moved`);
      await refusedUnchanged("log-missing");
    });
  },
  90_000,
);
