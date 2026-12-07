import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type LaunchRecord,
  readLaunches,
  readRecord,
  writeRecord,
} from "../lib/launches.ts";
import { readLaunch } from "../lib/read-launch.ts";
import { markedSince } from "../lib/launch-report.ts";
import { closeStateDb, stateDb } from "../lib/state.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    closeStateDb(dir);
    rmSync(dir, { recursive: true });
  }
});
function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-dispatch-identity-"));
  dirs.push(dir);
  return dir;
}

function record(id: string, over: Partial<LaunchRecord> = {}): LaunchRecord {
  return {
    version: 1,
    id,
    token: "t",
    action: "rearm",
    repo: "o/a",
    repoPath: "/r",
    pr: 7,
    account: "a",
    vendor: "claude",
    configDir: "/c",
    wallBackoffMs: 1,
    replaces: null,
    facts: "generation 1, exit 8, heartbeat x",
    createdAt: "2026-01-01T00:00:00.000Z",
    workspace: null,
    attempts: [],
    item: null,
    agentId: null,
    model: null,
    effort: null,
    released: false,
    command: null,
    marker: null,
    ...over,
  };
}

describe("launch identity", () => {
  it("rejects valid JSON whose indexed identity no longer matches the row", async () => {
    const dir = root();
    const original = record("20260101T000000Z-aaaaaaaa", { mark: "pickup:#1" });
    writeRecord(original, dir);
    const db = stateDb(dir);
    for (const change of [
      { repo: "other/repo" },
      { action: "takeover" },
      { pr: 8 },
      { createdAt: "2026-02-01T00:00:00.000Z" },
    ]) {
      db.query("UPDATE launches SET record = ? WHERE id = ?").run(
        JSON.stringify({ ...original, ...change }),
        original.id,
      );
      expect(readRecord(original.id, dir)).toBeNull();
      const read = await readLaunches(dir);
      expect(read.records).toEqual([]);
      expect(read.unreadable).toHaveLength(1);
      expect(read.unreadable[0]).toContain("indexed identity does not match");
      expect(markedSince(0, dir).unreadable[0]).toContain(
        "indexed identity does not match",
      );
      const readOnly = readLaunch(original.id, dir);
      expect(readOnly.ok).toBe(false);
      if (!readOnly.ok)
        expect(readOnly.failure.reason).toContain(
          "indexed identity does not match",
        );
    }
    writeRecord(original, dir);
    expect(readRecord(original.id, dir)?.id).toBe(original.id);
    db.query("UPDATE launches SET repo = ? WHERE id = ?").run(
      "other/repo",
      original.id,
    );
    expect(readRecord(original.id, dir)).toBeNull();
  });

  it("rejects a pickup whose JSON names another item", async () => {
    const dir = root();
    const original = record("20260101T000000Z-bbbbbbbb", {
      action: "pickup",
      pr: null,
      item: "#1",
    });
    writeRecord(original, dir);
    stateDb(dir)
      .query("UPDATE launches SET record = ? WHERE id = ?")
      .run(JSON.stringify({ ...original, item: "#2" }), original.id);
    const read = await readLaunches(dir);
    expect(read.records).toEqual([]);
    expect(read.unreadable).toHaveLength(1);
  });
});
