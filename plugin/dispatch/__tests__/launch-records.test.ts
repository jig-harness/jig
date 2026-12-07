import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectionDeadlineMs } from "../../runtime/launcher.ts";
import { holdRecord, type ApplyState } from "../lib/actions/launch.ts";
import { orcaRuntime } from "../lib/runtime/orca.ts";
import { driveHold } from "../lib/actions/drive-hold.ts";
import { consumeRearm, pendingRearm } from "../lib/actions/rearm-request.ts";
import { failed, ok } from "../../shared/outcome.ts";
import {
  type LaunchAttempt,
  type LaunchExit,
  type LaunchRecord,
  type LaunchClaim,
  claimRecord,
  pruneLaunches,
  readLaunches,
  readRecord,
  recordExit,
  removeRecord,
  settledEnds,
  settleEnds,
  type ReadRecord,
  writeRecord,
  isLaunchRecord,
} from "../lib/launches.ts";
import { launchHeads } from "../lib/failed-rearms.ts";
import { markedSince } from "../lib/launch-report.ts";
import { stateDb, closeStateDb } from "../lib/state.ts";
import type { DrivenPr } from "../lib/types.ts";
import { dispatchJobSpec } from "../install.ts";
import { duration } from "../lib/machine-config.ts";
import { settledRecords } from "../lib/shared-launches.ts";
import { admitRearm, lastAccount, slotTable } from "../lib/accounts.ts";
import { readRotationCursors } from "../lib/account-cursor.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    closeStateDb(dir);
    rmSync(dir, { recursive: true });
  }
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-dispatch-records-"));
  dirs.push(dir);
  return dir;
}

const WHO: LaunchClaim = {
  hostId: "",
  host: "h",
  bootId: "b",
  pid: 1,
  start: "s",
  claimedAt: "2026-01-01T00:00:00.000Z",
};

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

it("marks a stored record as reading only when the reader's validator accepts it", () => {
  const dir = root();
  const good = record("20260101T000000Z-cccccccc", {
    action: "pickup",
    pr: null,
    item: "#1",
  });
  const bad = record("20260101T000000Z-dddddddd", {
    pr: null,
    item: "#1",
    action: "pickup",
    version: 2 as unknown as 1,
  });
  writeRecord(good, dir);
  writeRecord(bad, dir);
  const reads = (id: string) =>
    (
      stateDb(dir)
        .query("SELECT record_reads AS r FROM launches WHERE id = ?")
        .get(id) as { r: number }
    ).r;
  expect(reads(good.id)).toBe(1);
  expect(reads(bad.id)).toBe(0);
  writeRecord({ ...bad, version: 1 }, dir);
  expect(reads(bad.id)).toBe(1);
  // A write by anything else (an older plugin) clears the marker.
  stateDb(dir)
    .query("UPDATE launches SET record = ? WHERE id = ?")
    .run('{"damaged":', good.id);
  expect(reads(good.id)).toBe(0);
});

it("records a new launch after the greatest ordinal, even when a resume copied an old ordinal", () => {
  const dir = root();
  const previous = ended(
    record("20260101T000000Z-aaaaaaaa", { accountLaunchOrdinal: 73 }),
    0,
    "2026-01-01T00:00:00.000Z",
  );
  const state = {
    root: dir,
    records: [previous],
    last: null,
    runtime: orcaRuntime(),
  } as ApplyState;
  const copied = record("20260201T000000Z-bbbbbbbb", {
    accountLaunchOrdinal: 2,
  });
  holdRecord(state, copied, {
    account: {
      name: "a",
      vendor: "claude",
      configDir: "/c",
      identity: "a",
      maxPerAccount: 2,
    },
    held: 0,
    wall: null,
    wallUnrecorded: false,
    weight: { configured: 100, reason: "fixture" },
  });
  expect(copied.accountLaunchOrdinal).toBe(74);
  expect(readRecord(copied.id, dir)?.accountLaunchOrdinal).toBe(74);
});

it("reads legacy launch records but rejects invalid account launch ordinals", () => {
  const original = record("ordinal-validation");
  expect(isLaunchRecord(original)).toBe(true);
  expect(isLaunchRecord({ ...original, credentialEnv: ["VAULT_TOKEN"] })).toBe(
    true,
  );
  for (const bad of [null, "VAULT_TOKEN", [1], {}])
    expect(isLaunchRecord({ ...original, credentialEnv: bad })).toBe(false);
  expect(isLaunchRecord({ ...original, accountLaunchOrdinal: 1 })).toBe(true);
  expect(
    isLaunchRecord({ ...original, runEndedAt: "2026-11-01T12:00:00.000Z" }),
  ).toBe(true);
  for (const bad of [null, false, "not a time"])
    expect(isLaunchRecord({ ...original, runEndedAt: bad })).toBe(false);
  for (const bad of [null, 0, -1, 1.5, "1", Number.POSITIVE_INFINITY])
    expect(isLaunchRecord({ ...original, accountLaunchOrdinal: bad })).toBe(
      false,
    );
});

it("reads a batch's missing-priority policy only as hold or start", () => {
  const original = record("missing-priority");
  for (const policy of ["hold", "start"])
    expect(isLaunchRecord({ ...original, missingPriority: policy })).toBe(true);
  for (const bad of [null, "", "later", 1])
    expect(isLaunchRecord({ ...original, missingPriority: bad })).toBe(false);
});

it("reads host-driver replacement metadata with an advisory start string", () => {
  const original = record("host-driver-replacement");
  const replacement = {
    clone: "clone@host",
    pr: 7,
    since: "2026-11-01T12:00:00.000Z",
  };
  expect(isLaunchRecord({ ...original, replacesHostDriver: replacement })).toBe(
    true,
  );
  expect(
    isLaunchRecord({
      ...original,
      replacesHostDriver: { ...replacement, since: "not a time" },
    }),
  ).toBe(true);
  for (const bad of [
    null,
    {},
    { ...replacement, clone: null },
    { ...replacement, pr: 0 },
    { ...replacement, pr: 1.5 },
    { ...replacement, since: null },
  ])
    expect(isLaunchRecord({ ...original, replacesHostDriver: bad })).toBe(
      false,
    );
});

it("retains one ordinal anchor per account when old records are collected", () => {
  const dir = root();
  const anchor = ended(
    record("20260101T000000Z-aaaaaaaa", { accountLaunchOrdinal: 73 }),
    0,
    "2026-01-01T00:00:00.000Z",
  );
  const later = ended(
    record("20260201T000000Z-bbbbbbbb", {
      account: "b",
      configDir: "/b",
      accountLaunchOrdinal: 21,
      createdAt: "2026-02-01T00:00:00.000Z",
    }),
    0,
    "2026-02-01T00:00:00.000Z",
  );
  expect(
    pruneLaunches([anchor, later], Date.parse("2027-01-01"), 7, dir),
  ).toEqual([]);
});

it("keeps each repository and stage's equal-weight cursor when its launch is pruned", () => {
  const dir = root();
  const quietRearm = ended(
    record("20260101T000000Z-cccccccc", {
      repo: "o/quiet",
      account: "b",
      configDir: "/b",
      accountLaunchOrdinal: 1,
    }),
    0,
    "2026-01-01T00:00:00.000Z",
  );
  const quietFollowup = ended(
    record("20260102T000000Z-dddddddd", {
      action: "followup",
      repo: "o/quiet",
      account: "c",
      configDir: "/c",
      createdAt: "2026-01-02T00:00:00.000Z",
      accountLaunchOrdinal: 1,
    }),
    0,
    "2026-01-02T00:00:00.000Z",
  );
  const laterRearm = ended(
    record("20260201T000000Z-eeeeeeee", {
      repo: "o/busy",
      account: "b",
      configDir: "/b",
      createdAt: "2026-02-01T00:00:00.000Z",
      accountLaunchOrdinal: 2,
    }),
    0,
    "2026-02-01T00:00:00.000Z",
  );
  const laterFollowup = ended(
    record("20260202T000000Z-ffffffff", {
      action: "followup",
      repo: "o/busy",
      account: "c",
      configDir: "/c",
      createdAt: "2026-02-02T00:00:00.000Z",
      accountLaunchOrdinal: 2,
    }),
    0,
    "2026-02-02T00:00:00.000Z",
  );
  const records = [quietRearm, quietFollowup, laterRearm, laterFollowup];
  const removed = pruneLaunches(records, Date.parse("2027-01-01"), 7, dir);
  const retained = records.filter(({ record }) => !removed.includes(record.id));
  const cursors = readRotationCursors(stateDb(dir));

  expect(removed).toEqual([quietRearm.record.id, quietFollowup.record.id]);
  expect(lastAccount(retained, "o/quiet", "rearm")).toBeNull();
  expect(lastAccount(retained, "o/quiet", "rearm", cursors)).toBe("b");
  expect(lastAccount(retained, "o/quiet", "followup", cursors)).toBe("c");

  const table = slotTable(
    ["a", "b", "c"].map((name) => ({
      name,
      vendor: "claude" as const,
      configDir: `/${name}`,
      identity: name,
      maxPerAccount: 1000,
    })),
    [],
    0,
    dir,
  );
  expect(
    admitRearm(
      table,
      null,
      {
        kind: "pass",
        deadlineSec: 5400,
        codex: { on: true },
        stage: "rearm",
        allowed: { repo: "o/quiet", providers: ["anthropic"] },
      },
      new Set(),
      retained,
      cursors,
    ),
  ).toMatchObject({ admitted: { account: { name: "c" } } });
});

it("refuses malformed stored test-lock observations while reading older records", () => {
  const original = record("wait-observation");
  const wait = {
    pid: 12,
    workspace: "/work/w",
    since: "2026-11-01T10:00:00.000Z",
    observedAt: "2026-11-01T10:01:00.000Z",
    waiting: true,
  };
  expect(isLaunchRecord(original)).toBe(true);
  expect(isLaunchRecord({ ...original, testLockWait: wait })).toBe(true);
  for (const bad of [
    null,
    {},
    { ...wait, pid: 0 },
    { ...wait, pid: 1.5 },
    { ...wait, workspace: null },
    { ...wait, since: "invalid" },
    { ...wait, observedAt: "invalid" },
    { ...wait, waiting: "yes" },
  ])
    expect(isLaunchRecord({ ...original, testLockWait: bad })).toBe(false);
});

function ended(r: LaunchRecord, code: number, at: string): ReadRecord {
  const exit: LaunchExit = { at, code, signal: null };
  return {
    record: r,
    state: { kind: "ended", exit, process: WHO },
    result: null,
  };
}

const silent = (started: string): DrivenPr => ({
  number: 7,
  url: "",
  title: "",
  head: "h",
  class: "silent",
  why: "",
  evidence: { generation: 1, exit: 8, heartbeat: "x", started } as never,
});

it("holds a delivered rearm only until its label removal is acknowledged, then permits another request at unchanged facts", () => {
  const request: DrivenPr = {
    ...silent(""),
    class: "re-armable",
    evidence: { generation: 1, exit: 8, heartbeat: "x", rearm: true },
  };
  const sent = record("20260101T000000Z-aaaaaaaa", {
    rearmLabel: "jig:rearm",
    attempts: [
      { at: "2026-01-01T00:00:00.000Z", outcome: "sent", detail: "accepted" },
    ],
  });
  const prior = ended(sent, 1, "2026-01-01T01:00:00.000Z");
  expect(driveHold(request, [prior]).kind).toBe("armed");
  request.evidence.generation = 2;
  request.evidence.heartbeat = "later";
  expect(driveHold(request, [prior]).kind).toBe("armed");
  sent.rearmConsumed = true;
  expect(driveHold(request, [prior]).kind).toBe("none");
});

it("keeps a refused request-label removal pending, then durably acknowledges its retry", async () => {
  const dir = root();
  const sent = record("20260101T000000Z-aaaaaaaa", {
    rearmLabel: "jig:rearm",
    attempts: [
      { at: "2026-01-01T00:00:00.000Z", outcome: "sent", detail: "accepted" },
    ],
  });
  writeRecord(sent, dir);
  const refused = await consumeRearm(sent, dir, async () =>
    failed("refused", "forge unavailable"),
  );
  expect(refused.ok).toBe(false);
  expect(pendingRearm(sent)).toBe(true);
  const removed = await consumeRearm(sent, dir, async () => ok(undefined));
  expect(removed.ok).toBe(true);
  expect(pendingRearm(sent)).toBe(false);
  expect(readRecord(sent.id, dir)?.rearmConsumed).toBe(true);
});

it("acknowledges a lost runtime receipt from the wrapper claim and retains it until acknowledgment", async () => {
  const dir = root();
  const lost = record("20260101T000000Z-aaaaaaaa", {
    rearmLabel: "jig:rearm",
    attempts: [{ at: WHO.claimedAt, outcome: "lost", detail: "response lost" }],
  });
  writeRecord(lost, dir);
  claimRecord(lost.id, WHO, dir);
  recordExit(lost.id, { at: WHO.claimedAt, code: 1, signal: null }, dir);
  const read = (await readLaunches(dir)).records;
  const request = {
    ...silent(""),
    class: "re-armable" as const,
    evidence: { rearm: true },
  };
  expect(driveHold(request, read).kind).toBe("armed");
  expect(pruneLaunches(read, Date.parse("2027-01-01"), 7, dir)).toEqual([]);
  let removals = 0;
  expect(
    (
      await consumeRearm(lost, dir, async () => {
        removals++;
        return ok(undefined);
      })
    ).ok,
  ).toBe(true);
  expect(removals).toBe(1);
  expect(readRecord(lost.id, dir)?.rearmConsumed).toBe(true);
  expect(
    pruneLaunches(
      (await readLaunches(dir)).records,
      Date.parse("2027-01-01"),
      7,
      dir,
    ),
  ).toEqual([lost.id]);
});

it("retains a delivered rearm acknowledgment past retention even after a non-refusal exit", () => {
  const dir = root();
  const sent = record("20260101T000000Z-aaaaaaaa", {
    rearmLabel: "jig:rearm",
    attempts: [{ at: WHO.claimedAt, outcome: "sent", detail: "accepted" }],
  });
  writeRecord(sent, dir);
  const read = ended(sent, 1, WHO.claimedAt);
  expect(pruneLaunches([read], Date.parse("2027-01-01"), 7, dir)).toEqual([]);
  sent.rearmConsumed = true;
  expect(pruneLaunches([read], Date.parse("2027-01-01"), 7, dir)).toEqual([
    sent.id,
  ]);
});

it("retains a pull request's latest re-arm that recorded its heads past retention, and prunes the older ones", () => {
  const dir = root();
  const older = record("20260101T000000Z-aaaaaaaa", { heads: "PR head a" });
  const latest = record("20260102T000000Z-bbbbbbbb", { heads: "PR head b" });
  const reads = [older, latest].map((r) => {
    writeRecord(r, dir);
    return ended(r, 1, r.createdAt);
  });
  expect(pruneLaunches(reads, Date.parse("2027-01-01"), 7, dir)).toEqual([
    older.id,
  ]);
});

it("prunes a latest re-arm that ended with exit 0, which can never hold its drive", () => {
  const dir = root();
  const done = record("20260101T000000Z-aaaaaaaa", { heads: "PR head a" });
  writeRecord(done, dir);
  expect(
    pruneLaunches(
      [ended(done, 0, done.createdAt)],
      Date.parse("2027-01-01"),
      7,
      dir,
    ),
  ).toEqual([done.id]);
});

it("keeps completion evidence only while its process-owned checkout exists", () => {
  const dir = root();
  const existing = join(dir, "existing");
  mkdirSync(existing);
  const gone = join(dir, "gone");
  const current = record("20260101T000000Z-aaaaaaaa", {
    workspace: { id: existing, path: existing },
  });
  const removed = record("20260102T000000Z-bbbbbbbb", {
    workspace: { id: gone, path: gone },
  });
  writeRecord(current, dir);
  writeRecord(removed, dir);

  expect(
    pruneLaunches(
      [
        ended(current, 0, current.createdAt),
        ended(removed, 0, removed.createdAt),
      ],
      Date.parse("2027-01-01"),
      7,
      dir,
    ),
  ).toEqual([current.id, removed.id]);
  expect(
    stateDb(dir)
      .query("SELECT id FROM process_worktree_completions ORDER BY id")
      .all(),
  ).toEqual([{ id: current.id }]);
});

it("keeps nothing of an older failed re-arm that a newer ended record without heads supersedes", () => {
  const dir = root();
  const older = record("20260101T000000Z-aaaaaaaa", { heads: "PR head a" });
  const newer = record("20260102T000000Z-bbbbbbbb");
  const reads = [older, newer].map((r) => {
    writeRecord(r, dir);
    return ended(r, 1, r.createdAt);
  });
  expect(pruneLaunches(reads, Date.parse("2027-01-01"), 7, dir)).toEqual([
    older.id,
    newer.id,
  ]);
});

it("keeps the older failed re-arm when only a newer cancelled record follows it", () => {
  const dir = root();
  const older = record("20260101T000000Z-aaaaaaaa", { heads: "PR head a" });
  const newer = record("20260102T000000Z-bbbbbbbb", {
    heads: "PR head b",
    cancelledAt: "2026-01-02T00:00:00.000Z",
  });
  writeRecord(older, dir);
  writeRecord(newer, dir);
  const reads: ReadRecord[] = [
    ended(older, 1, older.createdAt),
    {
      record: newer,
      state: { kind: "died", reason: "cancelled", process: { ...WHO, pid: 0 } },
      result: null,
    },
  ];
  expect(pruneLaunches(reads, Date.parse("2027-01-01"), 7, dir)).not.toContain(
    older.id,
  );
});

describe("the heads a re-arm launches at", () => {
  const drive = {
    number: 7,
    head: "feature/7",
    class: "re-armable",
    evidence: {},
  } as unknown as DrivenPr;
  const reader = (seen: Array<number | undefined>) => ({
    pr: async (_slug: string, _pr: number, timeoutSec?: number) => {
      seen.push(timeoutSec);
      return ok("a");
    },
    branch: async (_slug: string, _branch: string, timeoutSec?: number) => {
      seen.push(timeoutSec);
      return ok("b");
    },
  });

  it("are read within the time the tick has left", async () => {
    const seen: Array<number | undefined> = [];
    expect(await launchHeads("o/r", drive, reader(seen), 7_900)).toBe(
      "PR head a, branch head b",
    );
    expect(seen).toEqual([7, 7]);
  });

  it("are not read once the tick has no second left", async () => {
    const seen: Array<number | undefined> = [];
    expect(await launchHeads("o/r", drive, reader(seen), 400)).toBeNull();
    expect(seen).toEqual([]);
  });
});

describe("a takeover behind a refusal", () => {
  it("is not planned again on the facts the refusal answered", () => {
    const owner = ended(
      record("20260101T000000Z-aaaaaaaa"),
      0,
      "2026-01-01T02:00:00.000Z",
    );
    const refusal = ended(
      record("20260101T010000Z-bbbbbbbb", {
        action: "takeover",
        createdAt: "2026-01-01T01:00:00.000Z",
      }),
      20,
      "2026-01-01T01:05:00.000Z",
    );
    const hold = driveHold(silent("2026-01-01T00:30:00.000Z"), [
      owner,
      refusal,
    ]);
    expect(hold.kind).toBe("refused");
  });
});

describe("settled claim ends", () => {
  const HOST = "sha256:aaaa";
  const rec = ended(
    record("20260101T000000Z-aaaaaaaa"),
    0,
    "2026-01-01T00:00:00.000Z",
  );
  const claim = (id: number, end: unknown, host = HOST, trusted = true) =>
    ({
      id,
      stage: "drive",
      login: "l",
      createdAt: "2026-01-01T00:00:00.000Z",
      trusted,
      says: {
        ok: true,
        value: { host, record: rec.record.id, end, attempt: id },
      },
    }) as Record<string, unknown>;
  const settled = (claims: unknown[], written: number[] = []) =>
    settledRecords(
      new Map([[7, { ok: true, value: claims }]]) as never,
      HOST,
      [rec],
      new Set(written),
      "2026-01-02T00:00:00.000Z",
    );

  it("settles a record whose claim reads with its end, or whose end was just written", () => {
    expect(settled([claim(1, { at: "x" })])).toEqual([rec.record.id]);
    expect(settled([claim(1, null)], [1])).toEqual([rec.record.id]);
  });

  it("settles nothing on a listing that omits the claim, or on a claim that does not read", () => {
    expect(settled([])).toEqual([]);
    expect(settled([claim(1, { at: "x" }, "sha256:bbbb")])).toEqual([]);
    expect(settled([{ ...claim(1, null), says: { ok: false } }])).toEqual([]);
  });

  it("keeps a record unsettled while a trusted claim on its pull request does not read", () => {
    const bad = { ...claim(2, null), says: { ok: false } };
    expect(settled([claim(1, { at: "x" }), bad])).toEqual([]);
  });

  it("never settles a record that has no claim of its own, however old", () => {
    const later = (nowIso: string) =>
      settledRecords(
        new Map([[7, { ok: true, value: [] }]]) as never,
        HOST,
        [rec],
        new Set(),
        nowIso,
      );
    expect(later("2026-01-02T00:00:00.000Z")).toEqual([]);
    expect(later("2026-02-01T00:00:00.000Z")).toEqual([]);
  });

  it("keeps a record unsettled while any of its claims still has no confirmed end", () => {
    expect(settled([claim(1, { at: "x" }), claim(2, null)])).toEqual([]);
  });
});

describe("retention", () => {
  it("keeps cancellation proof until every shared end is confirmed", async () => {
    const dir = root();
    const cancelled = record("20260101T000000Z-aaaaaaaa", {
      createdAt: "2026-01-01T00:00:00.000Z",
      cancelledAt: "2026-01-01T00:00:00.000Z",
      endedAt: "2026-01-01T00:00:00.000Z",
    });
    writeRecord(cancelled, dir);
    const records = (await readLaunches(dir)).records;
    const now = Date.parse("2027-01-01");
    expect(pruneLaunches(records, now, 7, dir)).toEqual([]);
    expect((await readLaunches(dir)).records).toHaveLength(1);
    settleEnds([cancelled.id], "2026-12-31T00:00:00.000Z", dir);
    expect(pruneLaunches(records, now, 7, dir)).toEqual([cancelled.id]);
  });

  it("remembers a settled claim end until its record is pruned", () => {
    const dir = root();
    const a = ended(
      record("20260101T000000Z-aaaaaaaa"),
      0,
      "2026-01-01T00:00:00.000Z",
    );
    writeRecord(a.record, dir);
    expect([...settledEnds(dir)]).toEqual([]);
    settleEnds([a.record.id], "2026-01-02T00:00:00.000Z", dir);
    settleEnds([a.record.id], "2026-01-03T00:00:00.000Z", dir);
    expect([...settledEnds(dir)]).toEqual([a.record.id]);
    pruneLaunches([a], Date.parse("2027-01-01"), 7, dir);
    expect([...settledEnds(dir)]).toEqual([]);
  });

  it("forgets a settled claim end when its record is removed", () => {
    const dir = root();
    const a = ended(
      record("20260101T000000Z-aaaaaaaa"),
      0,
      "2026-01-01T00:00:00.000Z",
    );
    writeRecord(a.record, dir);
    settleEnds([a.record.id], "2026-01-02T00:00:00.000Z", dir);
    removeRecord(a.record.id, dir);
    expect([...settledEnds(dir)]).toEqual([]);
  });

  it("keys the standing refusal by repository as well as number", () => {
    const dir = root();
    const a = ended(
      record("20260101T000000Z-aaaaaaaa"),
      13,
      "2026-01-01T00:00:00.000Z",
    );
    const b = ended(
      record("20260102T000000Z-bbbbbbbb", {
        repo: "o/b",
        createdAt: "2026-01-02T00:00:00.000Z",
      }),
      13,
      "2026-01-02T00:00:00.000Z",
    );
    expect(pruneLaunches([a, b], Date.parse("2027-01-01"), 7, dir)).toEqual([]);
  });

  it("keeps each change's latest re-drive record past the retention", () => {
    const dir = root();
    const redrive = (id: string, change: string, at: string) =>
      ended(
        record(id, {
          createdAt: at,
          redrive: { cause: "conflicting", change },
        }),
        0,
        at,
      );
    const old = redrive(
      "20260101T000000Z-aaaaaaaa",
      "c1",
      "2026-01-01T00:00:00.000Z",
    );
    const other = redrive(
      "20260102T000000Z-bbbbbbbb",
      "c2",
      "2026-01-02T00:00:00.000Z",
    );
    const again = redrive(
      "20260103T000000Z-cccccccc",
      "c1",
      "2026-01-03T00:00:00.000Z",
    );
    // c1 was re-driven twice (a return to an older head): only its latest
    // record stays; c2's stays as the evidence for c2.
    expect(
      pruneLaunches([old, other, again], Date.parse("2027-01-01"), 7, dir),
    ).toEqual(["20260101T000000Z-aaaaaaaa"]);
  });

  it("keeps the latest record per change a replay moved on from, not only per current change", () => {
    const dir = root();
    const redrive = (
      id: string,
      change: string,
      at: string,
      earlier?: string[],
    ) =>
      ended(
        record(id, {
          createdAt: at,
          redrive: {
            cause: "conflicting",
            change,
            ...(earlier ? { earlier } : {}),
          },
        }),
        0,
        at,
      );
    const r1 = redrive(
      "20260101T000000Z-aaaaaaaa",
      "b",
      "2026-01-01T00:00:00.000Z",
      ["a"],
    );
    const r2 = redrive(
      "20260102T000000Z-bbbbbbbb",
      "b",
      "2026-01-02T00:00:00.000Z",
    );
    // r1 is the only evidence that "a" was attempted, so it stays.
    expect(pruneLaunches([r1, r2], Date.parse("2027-01-01"), 7, dir)).toEqual(
      [],
    );
  });

  it("keeps the latest arm of a pull request with no ledger, per head, past the retention", () => {
    const dir = root();
    const arm = (id: string, head: string, at: string) =>
      ended(
        record(id, { createdAt: at, facts: `no ledger, head ${head}` }),
        0,
        at,
      );
    const old = arm(
      "20260101T000000Z-aaaaaaaa",
      "h1",
      "2026-01-01T00:00:00.000Z",
    );
    const again = arm(
      "20260102T000000Z-bbbbbbbb",
      "h1",
      "2026-01-02T00:00:00.000Z",
    );
    // Only the earlier record of the same head goes; the latest stays as evidence.
    expect(
      pruneLaunches([old, again], Date.parse("2027-01-01"), 7, dir),
    ).toEqual(["20260101T000000Z-aaaaaaaa"]);
  });

  it("keeps an unreleased pickup until it is released", () => {
    const dir = root();
    const pickup = (released: boolean) =>
      ended(
        record("20260101T000000Z-aaaaaaaa", {
          action: "pickup",
          pr: null,
          item: "#12",
          released,
        }),
        1,
        "2026-01-01T00:00:00.000Z",
      );
    const now = Date.parse("2027-01-01");
    expect(pruneLaunches([pickup(false)], now, 7, dir)).toEqual([]);
    expect(pruneLaunches([pickup(true)], now, 7, dir)).toEqual([
      "20260101T000000Z-aaaaaaaa",
    ]);
  });

  it("keeps a batch pickup for its claimed secondary member after a newer primary pickup", () => {
    const dir = root();
    const batch = ended(
      record("20260101T000000Z-aaaaaaaa", {
        action: "pickup",
        pr: null,
        item: "#1",
        batchItems: [
          { key: "#1", person: "alex" },
          { key: "#2", person: "alex" },
        ],
        claimedItems: ["#2"],
      }),
      1,
      "2026-01-01T00:00:00.000Z",
    );
    const laterPrimary = ended(
      record("20260201T000000Z-bbbbbbbb", {
        action: "pickup",
        pr: null,
        item: "#1",
        createdAt: "2026-02-01T00:00:00.000Z",
      }),
      1,
      "2026-02-01T00:00:00.000Z",
    );
    expect(
      pruneLaunches([batch, laterPrimary], Date.parse("2027-01-01"), 7, dir),
    ).toEqual([]);
  });
});

describe("reading records", () => {
  it("leaves out a record that is incomplete or names another row", async () => {
    const dir = root();
    const good = record("20260101T000000Z-aaaaaaaa");
    writeRecord(good, dir);
    writeRecord(record("20260101T000001Z-bbbbbbbb", { createdAt: "x" }), dir);
    const { createdAt: _drop, ...partial } = record(
      "20260101T000002Z-cccccccc",
    );
    const raw = stateDb(dir).query(
      `INSERT INTO launches (id, repo, action, pr, item, created_at, record)
       VALUES (?, 'o/a', 'rearm', 7, NULL, '2026-01-01T00:00:00.000Z', ?)`,
    );
    raw.run("20260101T000002Z-cccccccc", JSON.stringify(partial));
    raw.run(
      "20260101T000003Z-dddddddd",
      JSON.stringify(record("20260101T000000Z-aaaaaaaa")),
    );
    const read = await readLaunches(dir);
    expect(read.records.map((r) => r.record.id)).toEqual([good.id]);
    expect(read.unreadable).toHaveLength(3);
  });

  it("reports a record whose launch marker is not a boolean as unreadable", async () => {
    const dir = root();
    const id = "20260101T000000Z-aaaaaaaa";
    stateDb(dir)
      .query(
        `INSERT INTO launches (id, repo, action, pr, item, created_at, record)
         VALUES (?, 'o/a', 'rearm', 7, NULL, '2026-01-01T00:00:00.000Z', ?)`,
      )
      .run(id, JSON.stringify({ ...record(id), launchCalled: "true" }));
    const read = await readLaunches(dir);
    expect(read.records).toEqual([]);
    expect(read.unreadable).toHaveLength(1);
  });
});

describe("the timer's job", () => {
  it("keeps the Orca command configuration and an explicit budget", () => {
    const spec = dispatchJobSpec(5, null, {
      ORCA_CLI_COMMAND: " /opt/orca/bin/orca ",
      ORCA_CLI_BIN_DIR: "/opt/orca/bin",
    });
    expect(spec.env).toEqual({
      ORCA_CLI_COMMAND: "/opt/orca/bin/orca",
      ORCA_CLI_BIN_DIR: "/opt/orca/bin",
    });
    expect(spec.deadlineSec).toBeGreaterThanOrEqual(6 * 3600);
    expect(collectionDeadlineMs({ JIG_LAUNCHER_DEADLINE_SEC: "21600" })).toBe(
      21_600_000,
    );
    expect(collectionDeadlineMs({})).toBe(10_800_000);
  });

  it("holds every duration inside a timer's range", () => {
    expect(duration("720h", "x")).toEqual({
      ok: false,
      failure: {
        code: "invalid",
        reason: expect.stringContaining("at most 24d"),
      },
    });
    expect(duration("576h", "x")).toEqual({ ok: true, value: 576 * 3_600_000 });
  });
});

it("refuses a delayed wrapper claim after the launch was cancelled or ended", () => {
  const dir = root();
  const cancelled = "20260101T000000Z-aaaaaaaa";
  const ended = "20260101T000001Z-bbbbbbbb";
  const at = "2026-01-01T00:01:00.000Z";
  writeRecord(record(cancelled, { cancelledAt: at }), dir);
  writeRecord(record(ended), dir);
  recordExit(ended, { at, code: null, signal: null }, dir);
  expect(claimRecord(cancelled, WHO, dir)).toBe(false);
  expect(claimRecord(ended, WHO, dir)).toBe(false);
});

describe("the marked records a report reads", () => {
  const mark = "⚙ dispatched · rearm #7 · launch 20260101T000000Z-aaaaaaaa";
  const sent: LaunchAttempt = {
    at: "2026-01-01T00:00:00.000Z",
    outcome: "sent",
    detail: "",
  };

  it("holds every marked record of the window, each with how its launch went", () => {
    const dir = root();
    writeRecord(
      record("20260101T000000Z-aaaaaaaa", { mark, attempts: [sent] }),
      dir,
    );
    // Claimed by its wrapper, though the tick never saved the launch's answer.
    writeRecord(record("20260101T000001Z-bbbbbbbb", { mark }), dir);
    expect(claimRecord("20260101T000001Z-bbbbbbbb", WHO, dir)).toBe(true);
    writeRecord(
      record("20260101T000002Z-cccccccc", {
        mark,
        attempts: [{ ...sent, outcome: "lost" }],
      }),
      dir,
    );
    writeRecord(
      record("20260101T000003Z-dddddddd", {
        mark,
        attempts: [{ ...sent, outcome: "failed" }],
      }),
      dir,
    );
    // Ended before any launch, as a follow-up whose marker could not be given back.
    writeRecord(record("20260101T000004Z-eeeeeeee", { mark }), dir);
    recordExit(
      "20260101T000004Z-eeeeeeee",
      { at: "2026-01-01T00:00:00.000Z", code: null, signal: null },
      dir,
    );
    // Outside the window, and written before records kept the mark.
    writeRecord(
      record("20250101T000000Z-ffffffff", {
        mark,
        attempts: [sent],
        createdAt: "2025-01-01T00:00:00.000Z",
      }),
      dir,
    );
    writeRecord(
      record("20260101T000005Z-abababab", { mark: null, attempts: [sent] }),
      dir,
    );
    const { records, unreadable } = markedSince(
      Date.parse("2026-01-01T00:00:00.000Z"),
      dir,
    );
    expect(unreadable).toEqual([]);
    expect(records.map((r) => [r.record.id, r.launch])).toEqual([
      ["20260101T000000Z-aaaaaaaa", "started"],
      ["20260101T000001Z-bbbbbbbb", "started"],
      ["20260101T000002Z-cccccccc", "lost"],
      ["20260101T000003Z-dddddddd", "not started"],
      ["20260101T000004Z-eeeeeeee", "not started"],
    ]);
  });

  it("lists a launch by the night it was recorded, not by when it was replayed", () => {
    const dir = root();
    writeRecord(
      record("20251231T000000Z-99999999", {
        mark,
        createdAt: "2025-12-31T00:00:00.000Z",
        attempts: [
          { ...sent, at: "2025-12-31T00:00:01.000Z", outcome: "lost" },
          { ...sent, at: "2026-01-01T00:00:05.000Z" },
        ],
      }),
      dir,
    );
    const { records } = markedSince(
      Date.parse("2026-01-01T00:00:00.000Z"),
      dir,
    );
    expect(records).toEqual([]);
    const night = markedSince(Date.parse("2025-12-31T00:00:00.000Z"), dir);
    expect(night.records.map((r) => [r.record.id, r.launch])).toEqual([
      ["20251231T000000Z-99999999", "started"],
    ]);
  });

  it("does not take a claim that does not read as proof of a launch, and names it", () => {
    const dir = root();
    writeRecord(record("20260101T000000Z-aaaaaaaa", { mark }), dir);
    stateDb(dir)
      .query("UPDATE launches SET claim = '{}' WHERE id = ?")
      .run("20260101T000000Z-aaaaaaaa");
    const { records, unreadable } = markedSince(
      Date.parse("2026-01-01T00:00:00.000Z"),
      dir,
    );
    expect(records.map((r) => [r.record.id, r.launch])).toEqual([
      ["20260101T000000Z-aaaaaaaa", "not started"],
    ]);
    expect(unreadable).toHaveLength(1);
    expect(unreadable[0]).toContain("claim of launch record");
  });
});
