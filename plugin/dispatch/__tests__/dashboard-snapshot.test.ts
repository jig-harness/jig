/**
 * The dashboard's snapshot of the state database: it carries the whole schema
 * and the rows of only the tables the page and its opener read; a dashboard serving it
 * reads it in place from read-only storage, writes nothing beside it and
 * answers as it would from the host's own database; and a reader of a
 * snapshot follows a newer one renamed over it.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExited } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import {
  closeDatabase,
  openDatabase,
  openKnownColumns,
  openSnapshot,
  openTransientDatabase,
  readInPlace,
  schemaVersion,
} from "../../shared/records/db.ts";
import { serveDashboard } from "../dashboard.ts";
import { writeDashboardSnapshot } from "../lib/dashboard-snapshot.ts";
import type { LineSnapshot } from "../lib/dashboard-contract.ts";
import { writeLine } from "../lib/line-store.ts";
import { type LogRow, writeRow } from "../lib/log.ts";
import {
  closeStateDb,
  MIGRATIONS,
  SCHEMA_VERSION,
  stateDb,
  statePath,
} from "../lib/state.ts";

const NOW = Date.parse("2026-11-27T12:00:00.000Z");
const posixTest = skipsOnWindows(
  "file-system",
  "read-only storage is set up with POSIX file modes",
)
  ? it.skip
  : it;

let dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs) {
    chmodSync(dir, 0o700);
    closeStateDb(dir);
    rmSync(dir, { recursive: true, force: true });
  }
  dirs = [];
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function ended(record: string, at: string): LogRow {
  return {
    kind: "ended",
    key: `ended ${record}`,
    at,
    repo: "example-org/web",
    stage: "rearm",
    target: "PR #1",
    record,
    account: "a",
    model: null,
    durationMs: 3_600_000,
    rounds: 2,
    class: "merged",
    reason: "merged",
    release: "0.2.0",
  } as LogRow;
}

const LINE: LineSnapshot = {
  version: 1,
  runId: "2026-11-27T11-55-00-000Z-1-aaaaaaaa",
  startedAt: "2026-11-27T11:55:00.000Z",
  finishedAt: "2026-11-27T11:56:00.000Z",
  exitStatus: 0,
  apply: true,
  applyWithheld: null,
  intervalMs: 300_000,
  longestTickMs: 60_000,
  plugin: "1.2.3",
  accounts: [],
  lastAccount: null,
  sessions: [],
  needs: [],
  queue: [],
  repos: [],
};

/** A host's state directory with two log rows, a tick's line and a row in a table the page never reads. */
function hostState(root = tempDir("dashboard-snapshot-host-")): string {
  writeRow(ended("r1", "2026-11-26T10:00:00.000Z"), root);
  writeRow(ended("r2", "2026-11-26T11:00:00.000Z"), root);
  writeLine(LINE, '{"runId":"the receipt"}', root);
  stateDb(root).run(
    "INSERT INTO pr_unread (repo, since) VALUES ('example-org/web', 1)",
  );
  closeStateDb(root);
  return root;
}

function count(db: Database, table: string): number {
  return (
    db.query(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }
  ).n;
}

function tables(db: Database): string[] {
  return (
    db
      .query(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
      )
      .all() as Array<{ name: string }>
  ).map((t) => t.name);
}

describe("the dashboard's snapshot", () => {
  it("carries the whole schema and the rows of only the tables the page and its opener read", () => {
    const host = hostState();
    const out = tempDir("dashboard-snapshot-feed-");
    const target = join(out, "state.sqlite");
    const written = writeDashboardSnapshot(host, target);
    expect(written.ok).toBe(true);
    if (!written.ok) return;
    expect(written.value.rows).toMatchObject({ log: 2, tick_line: 1 });
    // Spelled out, so a table dropped from the snapshot's own list fails here.
    expect(Object.keys(written.value.rows).sort()).toEqual([
      "db_meta",
      "db_migrations",
      "launches",
      "local_view",
      "log",
      "tick_line",
    ]);
    expect(existsSync(`${target}.new`)).toBe(false);

    const source = new Database(statePath(host), { readonly: true });
    const snapshot = new Database(target, { readonly: true });
    try {
      expect(tables(snapshot)).toEqual(tables(source));
      expect(count(snapshot, "log")).toBe(2);
      expect(count(snapshot, "tick_line")).toBe(1);
      expect(count(source, "pr_unread")).toBe(1);
      expect(count(snapshot, "pr_unread")).toBe(0);
      expect(
        (
          snapshot.query("PRAGMA user_version").get() as {
            user_version: number;
          }
        ).user_version,
      ).toBe(SCHEMA_VERSION);
      expect(
        (
          snapshot.query("PRAGMA journal_mode").get() as {
            journal_mode: string;
          }
        ).journal_mode,
      ).toBe("delete");
    } finally {
      source.close();
      snapshot.close();
    }
  });

  it("is refused, writing nothing, when the host has no database yet", () => {
    const out = tempDir("dashboard-snapshot-feed-");
    const target = join(out, "state.sqlite");
    const written = writeDashboardSnapshot(join(out, "no-state"), target);
    expect(written.ok).toBe(false);
    if (!written.ok) expect(written.failure.code).toBe("no-database");
    expect(readdirSync(out)).toEqual([]);
  });

  it("names a directory that is not there, and creates none", () => {
    const out = join(tempDir("dashboard-snapshot-feed-"), "feed");
    const written = writeDashboardSnapshot(
      hostState(),
      join(out, "state.sqlite"),
    );
    expect(written.ok).toBe(false);
    if (!written.ok)
      expect(written.failure.reason).toContain(
        `directory ${out} does not exist`,
      );
    expect(existsSync(out)).toBe(false);
  });

  posixTest(
    "writes the snapshot owner-only, so a common umask exposes no record to another user",
    () => {
      const host = hostState();
      const out = tempDir("dashboard-snapshot-feed-");
      const target = join(out, "state.sqlite");
      const before = process.umask(0o000);
      try {
        expect(writeDashboardSnapshot(host, target).ok).toBe(true);
      } finally {
        process.umask(before);
      }
      expect(statSync(target).mode & 0o777).toBe(0o600);
    },
  );

  posixTest(
    "keeps the mode a deployment gave the file it replaces, so its dashboard's user keeps access",
    () => {
      const host = hostState();
      const target = join(tempDir("dashboard-snapshot-feed-"), "state.sqlite");
      expect(writeDashboardSnapshot(host, target).ok).toBe(true);
      chmodSync(target, 0o640);
      expect(writeDashboardSnapshot(host, target).ok).toBe(true);
      expect(statSync(target).mode & 0o777).toBe(0o640);
    },
  );

  it("refuses a target that is the source itself, and leaves the source as it is", () => {
    const host = hostState();
    const source = statePath(host);
    const before = statSync(source).mtimeMs;
    const written = writeDashboardSnapshot(host, source);
    expect(written.ok).toBe(false);
    if (!written.ok) {
      expect(written.failure.code).toBe("snapshot-failed");
      expect(written.failure.reason).toContain(
        "is the dispatcher's own database",
      );
    }
    expect(statSync(source).mtimeMs).toBe(before);
    expect(schemaVersion(source)).toBe(SCHEMA_VERSION);
    expect(existsSync(`${source}.new`)).toBe(false);
    const db = new Database(source, { readonly: true });
    try {
      expect(count(db, "log")).toBe(2);
      expect(count(db, "pr_unread")).toBe(1);
    } finally {
      db.close();
    }
  });

  posixTest(
    "refuses every alias of the source: a `..` segment, a symbolic link and a hard link",
    () => {
      const host = hostState();
      const source = statePath(host);
      const out = tempDir("dashboard-snapshot-feed-");
      mkdirSync(join(host, "inner"));
      const link = join(out, "link.sqlite");
      symlinkSync(source, link);
      const hard = join(out, "hard.sqlite");
      linkSync(source, hard);
      const aliases = [`${host}/inner/../state.sqlite`, link, hard];
      for (const alias of aliases) {
        const written = writeDashboardSnapshot(host, alias);
        expect(written.ok).toBe(false);
        if (!written.ok)
          expect(written.failure.reason).toContain(
            "is the dispatcher's own database",
          );
      }
      // Both aliases are still there: the directory's listing order is the
      // filesystem's, not the order they were created in.
      expect(readdirSync(out).sort()).toEqual(["hard.sqlite", "link.sqlite"]);
      const db = new Database(source, { readonly: true });
      try {
        expect(count(db, "log")).toBe(2);
        expect(count(db, "pr_unread")).toBe(1);
      } finally {
        db.close();
      }
    },
  );

  posixTest(
    "refuses a target that is a file SQLite keeps beside the source, and leaves it as the dispatcher's connection left it",
    () => {
      const host = hostState();
      const source = statePath(host);
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        const sidecar = `${source}${suffix}`;
        writeFileSync(sidecar, "");
        const before = statSync(sidecar).ino;
        const written = writeDashboardSnapshot(host, sidecar);
        expect(written.ok).toBe(false);
        if (!written.ok) {
          expect(written.failure.code).toBe("snapshot-failed");
          expect(written.failure.reason).toContain(
            "is the dispatcher's own database",
          );
          expect(written.failure.reason).toContain(
            "or a file SQLite keeps beside it",
          );
        }
        // Still the file SQLite writes in place, never the copy renamed over it.
        expect(statSync(sidecar).ino).toBe(before);
        expect(existsSync(`${sidecar}.new`)).toBe(false);
      }
      const db = new Database(source, { readonly: true });
      try {
        expect(count(db, "log")).toBe(2);
      } finally {
        db.close();
      }
    },
  );

  posixTest(
    "refuses every alias of a file SQLite keeps beside the source: a `..` segment, a symbolic link and a hard link",
    () => {
      const host = hostState();
      const source = statePath(host);
      const wal = `${source}-wal`;
      writeFileSync(wal, "");
      const before = statSync(wal).ino;
      const out = tempDir("dashboard-snapshot-feed-");
      mkdirSync(join(host, "inner"));
      const link = join(out, "wal-link.sqlite");
      symlinkSync(wal, link);
      const hard = join(out, "wal-hard.sqlite");
      linkSync(wal, hard);
      for (const alias of [`${host}/inner/../state.sqlite-wal`, link, hard]) {
        const written = writeDashboardSnapshot(host, alias);
        expect(written.ok).toBe(false);
        if (!written.ok)
          expect(written.failure.reason).toContain(
            "or a file SQLite keeps beside it",
          );
      }
      // Still the file SQLite writes in place, never the copy renamed over it.
      expect(statSync(wal).ino).toBe(before);
      expect(existsSync(`${wal}.new`)).toBe(false);
    },
  );

  it("removes the journal a crashed write left beside the staged copy", () => {
    const out = tempDir("dashboard-snapshot-feed-");
    const target = join(out, "state.sqlite");
    writeFileSync(`${target}.new-journal`, "left by a crashed write");
    expect(writeDashboardSnapshot(hostState(), target).ok).toBe(true);
    expect(readdirSync(out)).toEqual(["state.sqlite"]);
  });

  it("brings a source behind this plugin's schema up to it, leaving the source as it is", () => {
    const host = tempDir("dashboard-snapshot-old-");
    const behind = openDatabase({
      path: statePath(host),
      migrations: MIGRATIONS.slice(0, -1),
    });
    if (!behind.ok) throw new Error(behind.failure.reason);
    closeDatabase(statePath(host));
    const target = join(tempDir("dashboard-snapshot-feed-"), "state.sqlite");
    const written = writeDashboardSnapshot(host, target);
    expect(written.ok && written.value.version).toBe(SCHEMA_VERSION);
    expect(schemaVersion(target)).toBe(SCHEMA_VERSION);
    expect(schemaVersion(statePath(host))).toBe(SCHEMA_VERSION - 1);
  });

  it("writes the file from the command line, and exits 1 when it cannot", async () => {
    const home = tempDir("dashboard-snapshot-home-");
    hostState(join(home, ".local", "state", "jig", "dispatch"));
    const run = (target: string) =>
      Bun.spawn(
        [
          process.execPath,
          resolve(import.meta.dir, "../../jig.ts"),
          "dispatch",
          "dashboard",
          "--snapshot",
          target,
        ],
        {
          env: { ...process.env, HOME: home, USERPROFILE: home },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
    const feed = tempDir("dashboard-snapshot-feed-");
    const target = join(feed, "state.sqlite");
    await expectSpawnExited(run(target), 0, "dashboard --snapshot");
    expect(readdirSync(feed)).toEqual(["state.sqlite"]);
    const snapshot = new Database(target, { readonly: true });
    expect(count(snapshot, "log")).toBe(2);
    snapshot.close();
    await expectSpawnExited(
      run(join(feed, "missing", "state.sqlite")),
      1,
      "dashboard --snapshot, refused",
    );
    const source = join(
      home,
      ".local",
      "state",
      "jig",
      "dispatch",
      "state.sqlite",
    );
    await expectSpawnExited(
      run(source),
      1,
      "dashboard --snapshot, refused as the source",
    );
    const live = new Database(source, { readonly: true });
    expect(count(live, "log")).toBe(2);
    live.close();
  });
});

describe("a reader of a snapshot", () => {
  it("follows a newer snapshot renamed over the one it holds", () => {
    const host = hostState();
    const out = tempDir("dashboard-snapshot-feed-");
    const target = join(out, "state.sqlite");
    const spec = { path: target, migrations: MIGRATIONS };
    expect(writeDashboardSnapshot(host, target).ok).toBe(true);
    try {
      const first = openSnapshot(spec);
      if (!first.ok || first.value === null) throw new Error("no snapshot");
      expect(count(first.value, "log")).toBe(2);
      const again = openSnapshot(spec);
      expect(again.ok && again.value).toBe(first.value);

      writeRow(ended("r3", "2026-11-26T12:00:00.000Z"), host);
      closeStateDb(host);
      expect(writeDashboardSnapshot(host, target).ok).toBe(true);
      const newer = openSnapshot(spec);
      if (!newer.ok || newer.value === null) throw new Error("no snapshot");
      expect(count(newer.value, "log")).toBe(3);
    } finally {
      closeDatabase(target);
    }
  });

  it("refuses a file this process holds open for writing", () => {
    const host = hostState();
    const spec = { path: statePath(host), migrations: MIGRATIONS };
    const writer = openDatabase(spec);
    if (!writer.ok) throw new Error(writer.failure.reason);
    try {
      const held = openSnapshot(spec);
      expect(held.ok).toBe(false);
    } finally {
      closeDatabase(spec.path);
    }
  });

  it("reads a file in place only until it is released", () => {
    const host = hostState();
    const spec = { path: statePath(host), migrations: MIGRATIONS };
    const release = readInPlace(spec.path);
    try {
      const held = openDatabase(spec);
      if (!held.ok) throw new Error(held.failure.reason);
      expect(() => held.value.run("DELETE FROM log")).toThrow("readonly");
    } finally {
      release();
    }
    const opened = openDatabase(spec);
    if (!opened.ok) throw new Error(opened.failure.reason);
    opened.value.run("DELETE FROM log");
    expect(count(opened.value, "log")).toBe(0);
  });

  it("stays read in place until its last holder releases it, by every open", () => {
    const host = hostState();
    const spec = { path: statePath(host), migrations: MIGRATIONS };
    const first = readInPlace(spec.path);
    const second = readInPlace(spec.path);
    try {
      first();
      first();
      const own = openTransientDatabase(spec);
      if (!own.ok) throw new Error(own.failure.reason);
      expect(() => own.value.run("DELETE FROM log")).toThrow("readonly");
      own.value.close();
    } finally {
      second();
    }
    const opened = openDatabase(spec);
    if (!opened.ok) throw new Error(opened.failure.reason);
    opened.value.run("DELETE FROM log");
  });

  it("stays read-only for a caller of known columns on a newer schema", () => {
    const host = hostState();
    const newer = new Database(statePath(host));
    newer.run("INSERT INTO db_migrations VALUES (?, 'newer', 'applied')", [
      SCHEMA_VERSION + 1,
    ]);
    newer.run(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    newer.run("UPDATE db_meta SET version = ?1, min_reader = ?1", [
      SCHEMA_VERSION + 1,
    ]);
    newer.close();
    const spec = { path: statePath(host), migrations: MIGRATIONS };
    const release = readInPlace(spec.path);
    try {
      const held = openKnownColumns(spec, { log: ["row"] });
      if (!held.ok) throw new Error(held.failure.reason);
      expect(() => held.value.run("DELETE FROM log")).toThrow("readonly");
    } finally {
      release();
    }
  });

  it("takes no acts", () => {
    expect(() =>
      serveDashboard({
        listen: { host: "127.0.0.1", port: null },
        port: 0,
        root: tempDir("dashboard-snapshot-acts-"),
        snapshot: true,
        acts: {} as never,
      }),
    ).toThrow("takes no acts");
  });

  posixTest(
    "serves it in place from read-only storage, writing nothing, with the host's own answers",
    async () => {
      const host = hostState();
      const feed = tempDir("dashboard-snapshot-feed-");
      const target = join(feed, "state.sqlite");
      expect(writeDashboardSnapshot(host, target).ok).toBe(true);
      chmodSync(target, 0o444);
      chmodSync(feed, 0o555);
      const before = readdirSync(feed);
      const modified = statSync(target).mtimeMs;
      const paths = ["/state", "/rows", "/scoreboard", "/receipt"];

      const script = join(tempDir("dashboard-snapshot-child-"), "serve.ts");
      writeFileSync(
        script,
        `
import { serveDashboard } from ${JSON.stringify(resolve(import.meta.dir, "../dashboard.ts"))};
const d = serveDashboard({ listen: { host: "127.0.0.1", port: null }, port: 0, root: process.argv[2], token: null, snapshot: true, now: () => ${NOW} });
const out = {};
for (const path of ${JSON.stringify(paths)}) {
  const r = await fetch(new URL(path, d.url));
  out[path] = { status: r.status, body: await r.text() };
}
d.stop();
console.log(JSON.stringify(out));
`,
      );
      const child = Bun.spawn([process.execPath, script, feed], {
        // The child shows times in the zone this process does.
        env: {
          ...process.env,
          TZ: Intl.DateTimeFormat().resolvedOptions().timeZone,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      await expectSpawnExited(child, 0, "the snapshot dashboard");
      const served = JSON.parse(
        await new Response(child.stdout).text(),
      ) as Record<string, { status: number; body: string }>;

      expect(readdirSync(feed)).toEqual(before);
      expect(statSync(target).mtimeMs).toBe(modified);

      const own = serveDashboard({
        listen: { host: "127.0.0.1", port: null },
        port: 0,
        root: host,
        token: null,
        now: () => NOW,
      });
      try {
        for (const path of paths) {
          const answer = await fetch(new URL(path, own.url));
          expect(served[path]?.status).toBe(200);
          expect(JSON.parse(served[path]?.body ?? "null")).toEqual(
            await answer.json(),
          );
        }
      } finally {
        own.stop();
      }
    },
  );
});
