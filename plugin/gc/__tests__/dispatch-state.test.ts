/**
 * The `dispatch-state` kind on a copy of a grown state database: it cuts
 * every steward digest but each repository's newest, removes the pickup
 * reads past their reuse window, and the file shrinks.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeStateDb, stateDb } from "../../dispatch/lib/state.ts";
import {
  PICKUP_READ_REUSE_DAYS,
  stateFileBytes,
} from "../../dispatch/lib/state-retention.ts";
import {
  keepStewardRun,
  type StewardDigest,
} from "../../dispatch/lib/steward.ts";
import { currentMs, parseMs } from "../../shared/time.ts";
import { dispatchStateKind } from "../kinds/dispatch-state.ts";

const DAY = 86_400_000;
const RUNS = 578;
const roots: string[] = [];
afterAll(() => {
  for (const r of roots) {
    closeStateDb(r);
    rmSync(r, { recursive: true, force: true });
  }
});

function digest(i: number): StewardDigest {
  return {
    version: 1,
    repo: "o/r",
    backlog: [{ kind: "stalled", target: `#${i}`, facts: "f" }],
    drives: [{ number: i, class: "parked", why: `why ${i} `.repeat(400) }],
    needs: [],
    queue: [{ identifier: `#${i}`, assignee: null, title: "t ".repeat(400) }],
    passes: [],
    failures: [],
    load: null,
    history: [{ text: `history ${i} `.repeat(5000) }],
  } as unknown as StewardDigest;
}

describe("the dispatch-state kind", () => {
  test("on a database with 578 steward runs, keeps only the newest whole and shrinks the file", async () => {
    const root = mkdtempSync(join(tmpdir(), "gc-dispatch-state-"));
    roots.push(root);
    const now = parseMs("2026-12-07T00:00:00.000Z");
    const start = now - 30 * DAY;
    for (let i = 0; i < RUNS; i++)
      keepStewardRun(`run-${i}`, digest(i), start + i * 60_000, root);
    const db = stateDb(root);
    db.query("UPDATE steward_runs SET submitted = 1").run();
    const put = db.query(
      "INSERT INTO pickup_reads (key, value, used_at_ms) VALUES (?, ?, ?)",
    );
    const stale = currentMs() - (PICKUP_READ_REUSE_DAYS + 1) * DAY;
    for (let i = 0; i < 200; i++)
      put.run(`versioned:old-${i}`, "x".repeat(2000), stale);
    put.run("versioned:live", "1", currentMs());
    db.query("PRAGMA wal_checkpoint(TRUNCATE)").all();
    const before = stateFileBytes(root);

    const kind = dispatchStateKind(root);
    const listed = await kind.inventory();
    if (!listed.ok) throw new Error(listed.failure.reason);
    expect(listed.value.map((r) => [r.id, r.details])).toEqual([
      ["steward-digests", { count: RUNS - 1 }],
      ["pickup-reads", { count: 200 }],
    ]);
    for (const resource of listed.value) {
      expect((await kind.prove(resource)).state).toBe("dead");
      expect((await kind.collect(resource)).outcome).toBe("collected");
      expect((await kind.prove(resource)).state).toBe("live");
    }

    const runs = db
      .query(
        "SELECT id, at_ms, submitted, digest_sha256, trimmed_at_ms FROM steward_runs",
      )
      .all() as Array<{
      id: string;
      at_ms: number;
      submitted: number;
      digest_sha256: string | null;
      trimmed_at_ms: number | null;
    }>;
    expect(runs).toHaveLength(RUNS);
    expect(
      runs.filter((r) => r.trimmed_at_ms === null).map((r) => r.id),
    ).toEqual([`run-${RUNS - 1}`]);
    for (const r of runs) {
      expect(r.submitted).toBe(1);
      expect(r.digest_sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(r.at_ms).toBe(start + Number(r.id.slice(4)) * 60_000);
    }
    const reads = db.query("SELECT key FROM pickup_reads").all();
    expect(reads).toEqual([{ key: "versioned:live" }]);
    expect(stateFileBytes(root) * 4).toBeLessThan(before);
    expect(await kind.inventory()).toEqual({ ok: true, value: [] });
  });

  test("plans nothing where the dispatcher never ran", async () => {
    const root = mkdtempSync(join(tmpdir(), "gc-dispatch-state-empty-"));
    roots.push(root);
    expect(await dispatchStateKind(root).inventory()).toEqual({
      ok: true,
      value: [],
    });
  });

  test("initializes legacy pickup reads even when none has expired", async () => {
    const root = mkdtempSync(join(tmpdir(), "gc-dispatch-state-legacy-"));
    roots.push(root);
    stateDb(root)
      .query(
        "INSERT INTO pickup_reads (key, value, used_at_ms) VALUES (?, ?, NULL)",
      )
      .run("legacy", "value");
    const kind = dispatchStateKind(root);
    const listed = await kind.inventory();
    if (!listed.ok) throw new Error(listed.failure.reason);
    expect(listed.value).toEqual([
      {
        id: "pickup-read-initialization",
        bytes: 0,
        details: { count: 1 },
      },
    ]);
    const [initialization] = listed.value;
    if (initialization === undefined)
      throw new Error("legacy read was not listed");
    expect((await kind.collect(initialization)).outcome).toBe("collected");
    expect(await kind.inventory()).toEqual({ ok: true, value: [] });
  });
});
