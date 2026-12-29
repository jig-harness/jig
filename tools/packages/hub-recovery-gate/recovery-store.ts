// Scope: the recovery log of one drill, seen by its owner: the Hub's own log in
// a file or a PostgreSQL database. The owner reads what the Hub wrote there, can
// damage it as no Hub can, and can take it out of reach.
import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  HostedRecoveryLog,
  RecoveryCoordinatorPort,
} from "../../../packages/hub/src/recovery-log/port.ts";
import {
  openPostgresRecoveryCoordinator,
  openPostgresRecoveryLog,
} from "../../../packages/hub/src/recovery-log/postgres.ts";
import {
  openSqliteRecoveryCoordinator,
  openSqliteRecoveryLog,
} from "../../../packages/hub/src/recovery-log/sqlite.ts";
import {
  digestBytes,
  entryDigest,
} from "../../../packages/hub/src/recovery-log/integrity.ts";
import { damageLog } from "../recovery-log/local-anchor.ts";
import {
  postgresAddress,
  recoveryDatabase,
} from "../recovery-log/postgres-fixture.ts";

export const INSTANCE = "hub";
const PARTITIONS = ["directory", "work"];

/** The logs a scenario runs against. PostgreSQL needs its disposable server. */
export const STORES = [
  { kind: "SQLite", skipped: false },
  { kind: "PostgreSQL", skipped: !postgresAddress },
] as const;
export type StoreKind = (typeof STORES)[number]["kind"];

interface Files {
  readonly recoveryUrlFile: string;
  readonly recoveryOperatorUrlFile: string;
}
type Row = Record<string, unknown>;

/** The statements that differ between the two logs. */
interface Owner {
  readonly query: (sql: string) => Promise<Row[]>;
  readonly change: (sql: string) => Promise<number>;
  readonly reach: (reachable: boolean) => Promise<unknown>;
}

/** Where the Hub's configuration puts a log in a file. */
export const logFile = (cwd: string) => join(cwd, "recovery-log.sqlite");

async function openLocal(cwd: string) {
  const path = logFile(cwd);
  using stack = new DisposableStack();
  let lock: DisposableStack | undefined;
  const release = () => {
    lock?.dispose();
    lock = undefined;
  };
  stack.defer(release);
  const owner: Owner = {
    async query(sql) {
      using db = new Database(path, { readonly: true });
      return db.query<Row, []>(sql).all();
    },
    // As a disk does that returns wrong bytes. The Hub notices another program
    // that writes the file by the file itself, which its own tests show.
    change: async (sql) => damageLog(path, sql, true),
    /** Another process that never lets go of the log's write lock. */
    async reach(reachable) {
      release();
      if (reachable) return;
      lock = new DisposableStack();
      // This handle cannot write, and closes last. So the file stays as it is.
      const keeper = lock.use(new Database(path, { readonly: true }));
      keeper.query("SELECT 1 FROM coordinator").get();
      lock.use(new Database(path)).run("BEGIN IMMEDIATE");
    },
  };
  const opened = stack.move();
  return {
    owner,
    // `provision` creates the file, so each use opens it.
    port: {
      log: {
        async withCurrentFence(
          ...args: Parameters<HostedRecoveryLog["withCurrentFence"]>
        ) {
          using log = openSqliteRecoveryLog(path);
          return await log.withCurrentFence(...args);
        },
      },
      coordinator: {
        async readCoordinator(instanceId: string) {
          using coordinator = openSqliteRecoveryCoordinator(path);
          return await coordinator.readCoordinator(instanceId);
        },
        async advanceFence(
          ...args: Parameters<RecoveryCoordinatorPort["advanceFence"]>
        ) {
          using coordinator = openSqliteRecoveryCoordinator(path);
          return await coordinator.advanceFence(...args);
        },
      },
    },
    async [Symbol.asyncDispose]() {
      opened.dispose();
    },
  };
}

async function openRemote(_cwd: string, files: Files) {
  const database = await recoveryDatabase(INSTANCE, PARTITIONS);
  const writer = database.login("writer").href;
  const operator = database.login("operator").href;
  writeFileSync(files.recoveryUrlFile, writer);
  writeFileSync(files.recoveryOperatorUrlFile, operator);
  await database.tamper();
  const sql = database.owner;
  const name = new URL(writer).pathname.slice(1);
  const roles = [writer, operator].map((url) => new URL(url).username);
  const owner: Owner = {
    query: (text) => sql.unsafe(text),
    change: async (text) => (await sql.unsafe(text)).count,
    async reach(reachable) {
      for (const role of roles)
        await sql.unsafe(
          reachable
            ? `GRANT USAGE ON SCHEMA public TO ${role}`
            : `REVOKE USAGE ON SCHEMA public FROM ${role}, PUBLIC`,
        );
      // A connection that was open before the change is closed as well.
      if (!reachable)
        await sql.unsafe(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname='${name}' AND usename IN ('${roles.join("','")}')`,
        );
    },
  };
  return {
    owner,
    port: {
      log: database.use(openPostgresRecoveryLog(writer)),
      coordinator: database.use(openPostgresRecoveryCoordinator(operator)),
    },
    [Symbol.asyncDispose]: () => database[Symbol.asyncDispose](),
  };
}

/** The newest decision about work as a later release would have written it: one
 * row more, of a table that this release lacks, with every digest right. */
function laterDecision(entry: Row) {
  const text = Buffer.from(entry.bytes as Uint8Array).toString("utf8");
  assert(text.endsWith("}]"), text);
  const row = `{"after_row":"[1]","before_row":null,"table_name":"later_release"}`;
  const payload = Buffer.from(`${text.slice(0, -1)},${row}]`);
  const payloadDigest = digestBytes(payload);
  return {
    payload: payload.toString("hex"),
    payloadDigest,
    digest: entryDigest({
      instanceId: INSTANCE,
      partition: "work",
      coordinatorFenceToken: Number(entry.coordinator_fence_token),
      seq: Number(entry.seq),
      expectedPrevSeq: Number(entry.prev_seq),
      expectedPrevDigest: String(entry.prev_digest),
      version: Number(entry.version),
      opId: String(entry.op_id),
      retryKey: entry.retry_key === null ? null : String(entry.retry_key),
      payloadDigest,
      decidedTransition: String(entry.decided_transition),
    }),
  };
}

export type RecoveryStore = Awaited<ReturnType<typeof openStore>>;

export async function openStore(kind: StoreKind, cwd: string, files: Files) {
  const { owner, port, ...opened } = await (kind === "SQLite"
    ? openLocal
    : openRemote)(cwd, files);
  const { query, change } = owner;
  const last = `(SELECT max(seq) FROM recovery_entry WHERE p='work')`;
  const payload = `digest=(SELECT payload_digest FROM recovery_entry WHERE p='work' AND seq=${last})`;
  return {
    port,
    reach: owner.reach,
    /** The fence, the epoch and every authority generation it recorded. */
    async position() {
      const [row = {}] = await query("SELECT * FROM coordinator");
      const advances = await query(
        "SELECT authority_generation AS g FROM authority_advance ORDER BY 1",
      );
      return {
        fence: Number(row.coordinator_fence_token),
        epoch: Number(row.recovery_epoch),
        generations: advances.map(({ g }) => Number(g)),
      };
    },
    /** Where each partition's decisions end. */
    async heads() {
      const rows = await query("SELECT p,seq,digest FROM anchor_head");
      return Object.fromEntries(
        rows.map(({ p, seq, digest }) => [p, `${seq}:${digest}`]),
      );
    },
    /** Put a later release's decision in the place of the newest one about
     * work, and return what takes it back. */
    async fromLaterRelease() {
      const [entry] = await query(
        `SELECT e.*,b.bytes FROM recovery_entry e JOIN recovery_payload b
           ON b.instance_id=e.instance_id AND b.digest=e.payload_digest
         WHERE e.p='work' AND e.seq=${last}`,
      );
      assert(entry);
      const later = laterDecision(entry);
      const bytes =
        kind === "SQLite"
          ? `x'${later.payload}'`
          : `'\\x${later.payload}'::bytea`;
      const point = async (digest: string, payloadDigest: string) => {
        for (const text of [
          `UPDATE recovery_entry SET entry_digest='${digest}',payload_digest='${payloadDigest}'
             WHERE p='work' AND seq=${Number(entry.seq)}`,
          `UPDATE anchor_head SET digest='${digest}' WHERE p='work'`,
        ])
          assert.equal(await change(text), 1);
      };
      await change(
        `INSERT INTO recovery_payload VALUES ('${INSTANCE}','${later.payloadDigest}',${bytes})`,
      );
      await point(later.digest, later.payloadDigest);
      return () =>
        point(String(entry.entry_digest), String(entry.payload_digest));
    },
    /** Damage the newest decision about work, as no role of the Hub can. */
    damage: {
      "a missing entry": () =>
        change(`DELETE FROM recovery_entry WHERE p='work' AND seq=${last}`),
      "a missing payload": () =>
        change(`DELETE FROM recovery_payload WHERE ${payload}`),
      "a changed payload": () =>
        change(
          `UPDATE recovery_payload SET bytes=${kind === "SQLite" ? "x'00'" : "'\\x00'::bytea"} WHERE ${payload}`,
        ),
    },
    [Symbol.asyncDispose]: () => opened[Symbol.asyncDispose](),
  };
}
