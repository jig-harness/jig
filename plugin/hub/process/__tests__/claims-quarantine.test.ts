/**
 * The claim quarantine as the process adapter starts the hub: a hub that
 * starts on a new database records a 6-minute quarantine before it serves
 * any host, a restart of the same database keeps the one it recorded, and a
 * hub started on a copy of its enrollment backup (which keeps the claims it
 * granted, but not its quarantine) records one again.
 */
import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { currentMs } from "../../../shared/time.ts";
import { QUARANTINE_MS } from "../../core/claims.ts";
import { backupEnrollment, DATABASE_FILE } from "../backup.ts";
import { startHub } from "../serve.ts";
import { parseHubSettings } from "../settings.ts";
import { openHubSqlite } from "../sqlite.ts";

const user = userInfo();
let roots: string[] = [];
afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots = [];
});

function settingsFor(database: string) {
  const root = mkdtempSync(join(tmpdir(), "jig-hub-quarantine-"));
  roots.push(root);
  const file = join(root, "settings.yaml");
  const contents = `user: ${user.username}\ndatabase: ${database}\nhost:\n  listen: [127.0.0.1:0]\nwebhooks:\n  listen: 127.0.0.1:0\nfeed:\n  socket: ${join(root, "feed.sock")}\n`;
  writeFileSync(file, contents, { mode: 0o600 });
  const settings = parseHubSettings(contents, file);
  if (!settings.ok) throw new Error(settings.failure.reason);
  return settings.value;
}

/** Starts a hub on `database`, runs `during` while it serves, and stops it. */
async function running(database: string, during?: () => void) {
  const stop = new AbortController();
  const started = await startHub({
    settings: settingsFor(database),
    identity: user,
    stop: stop.signal,
    jobs: {
      module: new URL("./slow-jobs.ts", import.meta.url).href,
      names: [],
    },
  });
  if (!started.ok) throw new Error(started.failure.reason);
  try {
    during?.();
  } finally {
    stop.abort();
    await started.value.stopped;
  }
}

interface Recorded {
  reason: string;
  startedAt: number;
  until: number;
}

function recordedIn(database: string): Recorded[] {
  const db = new Database(join(database, DATABASE_FILE), { readonly: true });
  try {
    return db
      .query(
        "SELECT reason, started_at AS startedAt, quarantine_until AS until FROM quarantine",
      )
      .all() as Recorded[];
  } finally {
    db.close();
  }
}

function dataDirectory(): string {
  const root = mkdtempSync(join(tmpdir(), "jig-hub-quarantine-data-"));
  roots.push(root);
  return join(root, "data");
}

test("a hub started on a new database records the quarantine before it serves, and a restart keeps it", async () => {
  const database = dataDirectory();
  const before = currentMs();
  let first: Recorded[] = [];
  await running(database, () => {
    first = recordedIn(database);
  });
  expect(first).toHaveLength(1);
  const [row] = first as [Recorded];
  expect(row.reason).toBe("new-database");
  expect(row.startedAt).toBeGreaterThanOrEqual(before);
  expect(row.until - row.startedAt).toBe(QUARANTINE_MS);
  await running(database);
  expect(recordedIn(database)).toEqual(first);
});

test("a hub started on a copy of its enrollment backup records the quarantine again", async () => {
  const database = dataDirectory();
  await running(database);
  const opened = openHubSqlite(join(database, DATABASE_FILE));
  if (!opened.ok) throw new Error(opened.failure.reason);
  opened.value.client.run(
    `INSERT INTO hub_claims (partition, stage, target, attempt, host, claim, granted_at, lease_until)
     VALUES ('repo:acme/widgets', 'drive', 'pull:12', 3, 'host-a', '{}', 1, 300001)`,
  );
  const backup = backupEnrollment(opened.value);
  opened.value.close();
  if (!backup.ok) throw new Error(backup.failure.reason);
  const restored = dataDirectory();
  mkdirSync(restored, { recursive: true, mode: 0o700 });
  copyFileSync(backup.value, join(restored, DATABASE_FILE));
  const before = currentMs();
  await running(restored);
  const [row, ...more] = recordedIn(restored);
  expect(more).toEqual([]);
  expect(row?.reason).toBe("restored");
  expect(row?.startedAt).toBeGreaterThanOrEqual(before);
  expect((row?.until ?? 0) - (row?.startedAt ?? 0)).toBe(QUARANTINE_MS);
  // The claims it granted came back with the copy.
  const db = new Database(join(restored, DATABASE_FILE), { readonly: true });
  try {
    expect(
      db.query("SELECT target, attempt, host FROM hub_claims").all(),
    ).toEqual([{ target: "pull:12", attempt: 3, host: "host-a" }]);
  } finally {
    db.close();
  }
});
