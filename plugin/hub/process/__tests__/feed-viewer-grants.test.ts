/**
 * A malformed `hub_viewer_grants` row grants nothing to its own viewer and
 * leaves the others' grants readable; the next sync repairs it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readViewerGrants,
  syncViewerGrants,
} from "../../core/feed-operations.ts";
import { DIRECTORY_PARTITION } from "../../core/partitions.ts";
import { runUnit } from "../../core/unit.ts";
import { createStorage } from "../../storage/storage.ts";
import { fakePorts } from "../../core/__tests__/fake-ports.ts";
import { openHubSqlite, type HubSqlite } from "../sqlite.ts";
import { DATABASE_FILE } from "../backup.ts";

const tempDirs: string[] = [];
const openedDbs: HubSqlite[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const db of openedDbs.splice(0)) db.close();
  for (const dir of tempDirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("stored viewer grants", () => {
  test("a malformed stored grant costs only its own viewer, and a sync repairs it", async () => {
    const dir = makeTempDir("jig-feed-bad-grant-");
    const opened = openHubSqlite(join(dir, DATABASE_FILE));
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    openedDbs.push(opened.value);
    const storage = createStorage(opened.value.db, opened.value);
    const now = 1_800_000_000_000;
    const ports = { ...fakePorts(), storage, clock: { now: () => now } };
    const grants = [
      { viewer: "alice@example.com", repositories: "all" as const },
      { viewer: "bob@example.com", repositories: ["acme/a"] },
    ];
    const sync = (current: typeof grants) =>
      runUnit(ports, { name: "sync", timeoutMs: 5_000 }, (ctx) =>
        storage.run(ctx, DIRECTORY_PARTITION, syncViewerGrants, {
          grants: current,
          actor: "jig-hub",
          now,
        }),
      );
    const read = () =>
      runUnit(ports, { name: "read", timeoutMs: 5_000 }, (ctx) =>
        storage.run(ctx, DIRECTORY_PARTITION, readViewerGrants, {}),
      );
    const corrupt = () =>
      opened.value.client
        .query(
          "UPDATE hub_viewer_grants SET repositories = '{' WHERE viewer = 'bob@example.com'",
        )
        .run();
    expect((await sync(grants)).ok).toBe(true);

    corrupt();
    const skipped = await read();
    expect(skipped.ok && skipped.value).toEqual(grants.slice(0, 1));
    expect((await sync(grants)).ok).toBe(true);
    const repaired = await read();
    expect(repaired.ok && repaired.value).toEqual(grants);

    corrupt();
    expect((await sync(grants.slice(0, 1))).ok).toBe(true);
    expect(
      opened.value.client.query("SELECT viewer FROM hub_viewer_grants").all(),
    ).toEqual([{ viewer: "alice@example.com" }]);
  });
});
