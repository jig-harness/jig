/**
 * The dashboard's snapshot of the state database: it carries the whole schema
 * and the rows of only the tables the page reads; a dashboard serving it
 * reads it in place from read-only storage, writes nothing beside it and
 * answers as it would from the host's own database; and a reader of a
 * snapshot follows a newer one renamed over it.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExited } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import {
  closeDatabase,
  openDatabase,
  openSnapshot,
  readInPlace,
} from "../../shared/records/db.ts";
import { serveDashboard } from "../dashboard.ts";
import {
  DASHBOARD_TABLES,
  writeDashboardSnapshot,
} from "../lib/dashboard-snapshot.ts";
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
function hostState(): string {
  const root = tempDir("dashboard-snapshot-host-");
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
  it("carries the whole schema and the rows of only the tables the page reads", () => {
    const host = hostState();
    const out = tempDir("dashboard-snapshot-feed-");
    const target = join(out, "state.sqlite");
    const written = writeDashboardSnapshot(host, target);
    expect(written.ok).toBe(true);
    if (!written.ok) return;
    expect(written.value.rows).toMatchObject({ log: 2, tick_line: 1 });
    expect(Object.keys(written.value.rows).sort()).toEqual(
      DASHBOARD_TABLES.filter((t) => t in written.value.rows).sort(),
    );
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
      const paths = ["/state", "/rows", "/scoreboard"];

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
