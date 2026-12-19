/**
 * The state database's retention: a superseded steward digest is cut to
 * what later reads check, never one whose pass still runs, and a pickup read
 * past its reuse window is removed, never the merge journal's.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { TICK_FORGE_LOGIN_KEY } from "../lib/pickup-reads.ts";
import { closeStateDb, stateDb, statePath } from "../lib/state.ts";
import {
  expiredPickupReads,
  PICKUP_READ_REUSE_DAYS,
  reclaimStateDb,
  recordNames,
  removeExpiredPickupReads,
  trimmedDigest,
  trimSupersededDigests,
} from "../lib/state-retention.ts";
import {
  keepStewardRun,
  readStewardDigest,
  recordBelongsToDigest,
  type StewardDigest,
} from "../lib/steward.ts";
import type { StewardRecord } from "../../shared/records/steward-record-shapes.ts";
import { judgedMembers } from "../lib/steward-backlog.ts";

const DAY = 86_400_000;
const roots: string[] = [];
function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "state-retention-"));
  roots.push(dir);
  return dir;
}
afterAll(() => {
  for (const r of roots) {
    closeStateDb(r);
    rmSync(r, { recursive: true, force: true });
  }
});

/** A digest holding a fact for every record kind's membership check, and output that retention drops. */
function fullDigest(repo = "o/r"): StewardDigest {
  return {
    version: 1,
    repo,
    backlog: [
      { kind: "redrive", target: "PR #3", facts: "f" },
      { kind: "rerun-checks", target: "PR #4", facts: "f" },
      { kind: "rerun-checks", target: "Release v1", facts: "f" },
      { kind: "facet", target: "#9", facts: "size,priority" },
      { kind: "facet", target: "#12", facts: "size" },
      { kind: "stalled", target: "#10", facts: "f" },
      { kind: "followup-failed", target: "#11", facts: "f", record: "r11" },
    ],
    remit: ["settle", "retry-followup"],
    drives: [
      {
        number: 3,
        class: "parked",
        stewardRedrive: { why: "stale" },
        why: "long text ".repeat(50),
      },
      { number: 4, class: "done", why: "long text ".repeat(50) },
    ],
    needs: [{ target: "#5", reason: "long reason ".repeat(50) }],
    framed: [{ target: "#6", framing: "long framing ".repeat(50) }],
    queue: [
      { identifier: "#9", assignee: "someone", title: "t ".repeat(50) },
      { identifier: "#12", assignee: null, title: "t" },
    ],
    passes: [
      {
        record: "p1",
        action: "pickup",
        target: "#7",
        question: "q?",
        said: "said",
      },
    ],
    failures: [{ key: "k", detail: "d ".repeat(50) }],
    load: { slots: 3 },
    history: [{ big: "h ".repeat(500) }],
    unreported: [
      {
        record: "u1",
        action: "pickup",
        target: "#8",
        excerpt: { untrusted: true, text: "transcript ".repeat(100) },
        output: "tail",
      },
    ],
    targets: [
      {
        target: "#10",
        workspace: { ok: true, value: { path: "/w", log: "x ".repeat(500) } },
        lastPass: {
          record: "p1",
          output: {
            untrusted: true,
            tail: "out ".repeat(200),
            truncated: false,
          },
        },
        pullRequests: {
          ok: true,
          value: [{ number: 21, title: "t ".repeat(50) }],
        },
        checks: { ok: true, value: [] },
      },
    ],
    releases: [
      {
        target: "Release v1",
        tag: "v1",
        item: "#13",
        eligible: true,
        checkRuns: { ok: true, value: { head: "abc", runs: [77] } },
      },
    ],
    refused: [{ record: 1, kind: "order", targets: ["#9"], refusal: "held" }],
  } as unknown as StewardDigest;
}

/** A record of each kind that belongs to the digest, and one that does not. */
const RECORDS: Array<[string, unknown]> = [
  ["rearm in", { kind: "rearm", target: "PR #3" }],
  ["rearm out", { kind: "rearm", target: "PR #99" }],
  ["redrive in", { kind: "redrive", target: "PR #3" }],
  ["redrive out", { kind: "redrive", target: "PR #4" }],
  ["rerun-checks in", { kind: "rerun-checks", target: "PR #4" }],
  [
    "rerun-checks release in",
    { kind: "rerun-checks", target: "Release v1", run: "77" },
  ],
  [
    "rerun-checks release out",
    { kind: "rerun-checks", target: "Release v1", run: "78" },
  ],
  ["need in", { kind: "need", target: "#5" }],
  ["need out", { kind: "need", target: "#6" }],
  ["resume in", { kind: "resume", record: "p1" }],
  ["resume out", { kind: "resume", record: "p2" }],
  ["facet in", { kind: "facet", target: "#9", facet: "size" }],
  ["facet out", { kind: "facet", target: "#12", facet: "size" }],
  ["order in", { kind: "order", targets: ["#9", "#12"] }],
  ["order out", { kind: "order", targets: ["#9", "#99"] }],
  [
    "settle in",
    { kind: "settle", target: "#10", action: "close", pr: "PR #21" },
  ],
  [
    "settle out",
    { kind: "settle", target: "#10", action: "close", pr: "PR #22" },
  ],
  [
    "retry-followup in",
    { kind: "retry-followup", target: "#11", record: "r11" },
  ],
  [
    "retry-followup out",
    { kind: "retry-followup", target: "#11", record: "r12" },
  ],
  ["cause in", { kind: "cause", record: "u1" }],
  ["cause out", { kind: "cause", record: "u2" }],
];

/** The entries a tick reads again for a record, by the record's own names, in every list that holds them. */
function namedEntries(digest: StewardDigest, record: Record<string, unknown>) {
  const names = recordNames([record]).names;
  return {
    drives: digest.drives.filter((d) => names.has(`PR #${d.number}`)),
    needs: digest.needs.filter((n) => names.has(n.target)),
    queue: digest.queue.filter((i) => names.has(i.identifier)),
    passes: digest.passes.filter((p) => names.has(p.record)),
    unreported: (digest.unreported ?? []).filter((r) => names.has(r.record)),
    targets: (digest.targets ?? []).filter((t) => names.has(t.target)),
    releases: (digest.releases ?? []).filter((r) => names.has(r.target)),
    backlog: digest.backlog,
    refused: digest.refused,
    remit: digest.remit,
  };
}

describe("a trimmed steward digest", () => {
  test("keeps whole, and answers membership for, every entry the run's own records name", () => {
    const whole = fullDigest();
    for (const [label, record] of RECORDS.filter(([l]) => l.endsWith(" in"))) {
      const trimmed = trimmedDigest(whole, recordNames([record]));
      const r = record as StewardRecord;
      expect([label, recordBelongsToDigest(r, whole)]).toEqual([label, true]);
      expect([label, recordBelongsToDigest(r, trimmed)]).toEqual([label, true]);
      const kept = record as Record<string, unknown>;
      expect([label, namedEntries(trimmed, kept)]).toEqual([
        label,
        namedEntries(whole, kept),
      ]);
    }
  });

  test("keeps the history only for a run that re-arms", () => {
    const whole = fullDigest();
    const rearm = trimmedDigest(whole, recordNames([RECORDS[0]?.[1]]));
    expect(rearm.history).toEqual(whole.history);
    const need = trimmedDigest(
      whole,
      recordNames([{ kind: "need", target: "#5" }]),
    );
    expect(need.history).toBeUndefined();
  });

  test("keeps the backlog and refusals and drops every entry no record names", () => {
    const text = JSON.stringify(trimmedDigest(fullDigest(), recordNames([])));
    expect(text).toContain('"followup-failed"');
    expect(text).toContain('"refusal":"held"');
    for (const dropped of [
      "transcript",
      "out out",
      "long reason",
      "long text",
      "h h",
      '"said":"said"',
    ])
      expect(text).not.toContain(dropped);
    expect(text.length * 4).toBeLessThan(JSON.stringify(fullDigest()).length);
  });
});

describe("trimming superseded runs", () => {
  test("cuts every run but the newest of each repository, keeping time, submission and the whole digest's hash", () => {
    const dir = root();
    const db = stateDb(dir);
    const texts = new Map<string, string>();
    for (let i = 0; i < 5; i++) {
      keepStewardRun(`a${i}`, fullDigest("o/a"), i * DAY, dir);
      texts.set(`a${i}`, JSON.stringify(fullDigest("o/a")));
    }
    keepStewardRun("b0", fullDigest("o/b"), DAY, dir);
    db.query(
      "UPDATE steward_runs SET submitted = 1 WHERE id IN ('a1', 'a3')",
    ).run();
    const cut = trimSupersededDigests(10 * DAY, dir);
    expect(cut.runs).toBe(4);
    expect(cut.bytes).toBeGreaterThan(0);
    const rows = db
      .query(
        "SELECT id, at_ms, submitted, digest_sha256, digest_bytes, trimmed_at_ms FROM steward_runs ORDER BY id",
      )
      .all() as Array<{
      id: string;
      at_ms: number;
      submitted: number;
      digest_sha256: string;
      digest_bytes: number;
      trimmed_at_ms: number | null;
    }>;
    const whole = rows.filter((r) => r.trimmed_at_ms === null).map((r) => r.id);
    expect(whole).toEqual(["a4", "b0"]);
    for (const r of rows.filter((x) => x.id.startsWith("a"))) {
      const text = texts.get(r.id) ?? "";
      expect(r.digest_sha256).toBe(
        createHash("sha256").update(text).digest("hex"),
      );
      expect(r.digest_bytes).toBe(Buffer.byteLength(text));
      expect(r.at_ms).toBe(Number(r.id.slice(1)) * DAY);
    }
    expect(rows.find((r) => r.id === "a1")?.submitted).toBe(1);
    expect(rows.find((r) => r.id === "a2")?.submitted).toBe(0);
    expect(trimSupersededDigests(10 * DAY, dir).runs).toBe(0);
  });

  test("a cut run keeps whole what its submitted records name", () => {
    const dir = root();
    const db = stateDb(dir);
    keepStewardRun("old", fullDigest(), 0, dir);
    keepStewardRun("new", fullDigest(), DAY, dir);
    db.query(
      "INSERT INTO steward_records (run, repo, value) VALUES ('old', 'o/r', ?), ('old', 'o/r', ?)",
    ).run(
      JSON.stringify({ kind: "need", target: "PR #3", reason: "r" }),
      JSON.stringify({
        kind: "settle",
        target: "#10",
        action: "close",
        pr: "PR #21",
        reason: "r",
      }),
    );
    db.query("UPDATE steward_runs SET submitted = 1").run();
    expect(trimSupersededDigests(2 * DAY, dir).runs).toBe(1);
    const cut = readStewardDigest("old", dir);
    if (!cut.ok) throw new Error(cut.failure.reason);
    const whole = fullDigest();
    expect(cut.value.drives).toEqual(
      whole.drives.filter((d) => d.number === 3),
    );
    expect(cut.value.targets).toEqual(whole.targets);
    expect(cut.value.queue).toEqual([]);
  });

  test("a trimmed run still reads as a digest and its backlog still counts as judged", () => {
    const dir = root();
    keepStewardRun("old", fullDigest(), 0, dir);
    keepStewardRun("new", { ...fullDigest(), backlog: [] }, DAY, dir);
    stateDb(dir).query("UPDATE steward_runs SET submitted = 1").run();
    expect(trimSupersededDigests(2 * DAY, dir).runs).toBe(1);
    expect(readStewardDigest("old", dir).ok).toBe(true);
    expect(judgedMembers("o/r", dir).size).toBe(7);
  });

  test("keeps a superseded run whose pass still runs or is still being started", () => {
    const dir = root();
    const db = stateDb(dir);
    keepStewardRun("running", fullDigest(), 0, dir);
    keepStewardRun("starting", fullDigest(), 10 * DAY - 60_000, dir);
    keepStewardRun("ended", fullDigest(), DAY, dir);
    keepStewardRun("newest", fullDigest(), 10 * DAY, dir);
    const launch = db.query(
      "INSERT INTO launches (id, repo, action, created_at, record, exit) VALUES (?, 'o/r', 'steward', '2026-01-01T00:00:00.000Z', '{}', ?)",
    );
    launch.run("running", null);
    launch.run("ended", '{"code":0}');
    expect(trimSupersededDigests(10 * DAY, dir).runs).toBe(1);
    const whole = db
      .query(
        "SELECT id FROM steward_runs WHERE trimmed_at_ms IS NULL ORDER BY id",
      )
      .all() as Array<{ id: string }>;
    expect(whole.map((r) => r.id)).toEqual(["newest", "running", "starting"]);
  });

  test("replaces an unreadable superseded digest with a marker, leaving an unavailable whole fingerprint absent", () => {
    const dir = root();
    keepStewardRun("bad", fullDigest(), 0, dir);
    keepStewardRun("good", fullDigest(), DAY, dir);
    stateDb(dir)
      .query(
        "UPDATE steward_runs SET digest = 'not json', digest_sha256 = NULL, digest_bytes = NULL WHERE id = 'bad'",
      )
      .run();
    expect(trimSupersededDigests(2 * DAY, dir).runs).toBe(1);
    const row = stateDb(dir)
      .query(
        "SELECT digest, digest_sha256, digest_bytes FROM steward_runs WHERE id = 'bad'",
      )
      .get() as {
      digest: string;
      digest_sha256: string | null;
      digest_bytes: number | null;
    };
    expect(row.digest).toContain("unreadable digest removed");
    expect(row.digest_sha256).toBeNull();
    expect(row.digest_bytes).toBeNull();
  });
});

describe("pickup read retention", () => {
  test("removes cached reads unused past the window, never durable safety state", () => {
    const dir = root();
    const db = stateDb(dir);
    const now = 100 * DAY;
    const old = now - (PICKUP_READ_REUSE_DAYS + 1) * DAY;
    const put = db.query(
      "INSERT INTO pickup_reads (key, value, used_at_ms) VALUES (?, '1', ?)",
    );
    put.run("versioned:old", old);
    put.run("versioned:recent", now - DAY);
    put.run("delegated-merge:o/r:1:abc", old);
    put.run("delegated-merge-cursor:o/r:audit", old);
    put.run("red-base:o/r", old);
    put.run(TICK_FORGE_LOGIN_KEY, old);
    put.run("legacy", null);
    expect(expiredPickupReads(db, now).rows).toBe(1);
    expect(removeExpiredPickupReads(now, dir)).toBe(1);
    const keys = (
      db.query("SELECT key FROM pickup_reads ORDER BY key").all() as Array<{
        key: string;
      }>
    ).map((r) => r.key);
    expect(keys).toEqual([
      "delegated-merge-cursor:o/r:audit",
      "delegated-merge:o/r:1:abc",
      "legacy",
      "red-base:o/r",
      TICK_FORGE_LOGIN_KEY,
      "versioned:recent",
    ]);
    // An entry written without its use time counts from the run that found it.
    const legacy = db
      .query("SELECT used_at_ms AS used FROM pickup_reads WHERE key = 'legacy'")
      .get() as { used: number };
    expect(legacy.used).toBe(now);
    expect(
      removeExpiredPickupReads(now + (PICKUP_READ_REUSE_DAYS + 1) * DAY, dir),
    ).toBe(2);
  });

  test("a read or a write stamps the entry's use", async () => {
    const home = root();
    const script = join(home, "touch.ts");
    const lib = join(import.meta.dir, "..", "lib");
    writeFileSync(
      script,
      `import { pickupReads } from ${JSON.stringify(join(lib, "pickup-reads.ts"))};
import { stateDb } from ${JSON.stringify(join(lib, "state.ts"))};
pickupReads.set("written", { a: 1 });
const db = stateDb();
db.query("INSERT INTO pickup_reads (key, value, used_at_ms) VALUES ('read', '2', 5)").run();
const read = pickupReads.get("read");
const rows = db.query("SELECT key, used_at_ms AS used FROM pickup_reads ORDER BY key").all();
console.log(JSON.stringify({ read, rows }));
`,
    );
    const child = Bun.spawnSync(["bun", script], {
      env: { ...process.env, HOME: home, USERPROFILE: home },
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(
      { exitCode: child.exitCode, stdout: child.stdout, stderr: child.stderr },
      0,
      "pickup read stamp",
    );
    const out = JSON.parse(child.stdout.toString()) as {
      read: number;
      rows: Array<{ key: string; used: number }>;
    };
    expect(out.read).toBe(2);
    for (const row of out.rows) expect(row.used).toBeGreaterThan(1_000_000);
  });
});

describe("reclaiming freed space", () => {
  test("gives removed pages back to the disk and truncates the log", () => {
    const dir = root();
    const db = stateDb(dir);
    const now = 100 * DAY;
    const old = now - (PICKUP_READ_REUSE_DAYS + 1) * DAY;
    db.query(
      "INSERT INTO pickup_reads (key, value, used_at_ms) VALUES ('versioned:big', ?, ?)",
    ).run("x".repeat(20 * 1024 * 1024), old);
    db.query(
      "INSERT INTO pickup_reads (key, value, used_at_ms) VALUES ('versioned:kept', 'small', ?)",
    ).run(now);
    db.query("PRAGMA wal_checkpoint(TRUNCATE)").all();
    const before = statSync(statePath(dir)).size;
    expect(before).toBeGreaterThan(16 * 1024 * 1024);
    expect(removeExpiredPickupReads(now, dir)).toBe(1);
    const reclaimed = reclaimStateDb(dir);
    expect(reclaimed).toEqual({ reclaimPending: false, logBusy: false });
    const autoVacuum = db.query("PRAGMA auto_vacuum").get() as Record<
      string,
      number
    >;
    expect(Object.values(autoVacuum)[0]).toBe(2);
    expect(statSync(statePath(dir)).size).toBeLessThan(before / 2);
    const wal = `${statePath(dir)}-wal`;
    expect(existsSync(wal) ? statSync(wal).size : 0).toBe(0);
    const kept = db
      .query("SELECT value FROM pickup_reads WHERE key = 'versioned:kept'")
      .get() as { value: string };
    expect(kept.value).toBe("small");
  });
});
