import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureIdentity } from "../../shared/liveness.ts";
import { clearMain } from "../clear.ts";
import { CLEARED_REASON } from "../lib/cleared-claims.ts";
import {
  claimRecord,
  type LaunchRecord,
  readLaunches,
  recordExit,
  settledEnds,
  writeRecord,
} from "../lib/launches.ts";
import { endOfRecord } from "../lib/shared-launch-ends.ts";
import { closeStateDb, stateDb } from "../lib/state.ts";
import {
  claimOf,
  HOST,
  type MemoryRecords,
  memoryRecords,
} from "./memory-shared-records.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    closeStateDb(dir);
    rmSync(dir, { recursive: true });
  }
});

const ID = "20260101T000000Z-aaaaaaaa";
const workspace = { id: "w", path: "/w" };

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-dispatch-clear-"));
  dirs.push(dir);
  return dir;
}

function record(over: Partial<LaunchRecord> = {}): LaunchRecord {
  return {
    version: 1,
    id: ID,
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
    facts: "f",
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

interface Cleared {
  code: number;
  /** What it printed on standard output, as JSON; `null` when it printed nothing. */
  out: Record<string, unknown> | null;
  err: string;
}

async function run(
  dir: string,
  shared: MemoryRecords = memoryRecords(),
): Promise<Cleared> {
  const errs: string[] = [];
  const outs: string[] = [];
  const err = spyOn(console, "error").mockImplementation((m: string) => {
    errs.push(m);
  });
  const out = spyOn(console, "log").mockImplementation((m: string) => {
    outs.push(m);
  });
  try {
    const code = await clearMain(ID, dir, shared.forge);
    const printed = outs.at(-1);
    return {
      code,
      out:
        printed === undefined
          ? null
          : (JSON.parse(printed) as Record<string, unknown>),
      err: errs.join("\n"),
    };
  } finally {
    err.mockRestore();
    out.mockRestore();
  }
}

async function clear(dir: string): Promise<number> {
  return (await run(dir)).code;
}

/** Claim the record for a process on a host this machine cannot see, so its state reads unknown. */
function claimElsewhere(dir: string): void {
  claimRecord(
    ID,
    {
      hostId: "another-host-id",
      host: "another-host",
      bootId: "another-boot",
      pid: 4242,
      start: "Mon Nov  2 10:00:00 2026",
      claimedAt: "2026-01-01T00:00:00.000Z",
    },
    dir,
  );
}

function present(dir: string): boolean {
  return (
    stateDb(dir).query("SELECT 1 FROM launches WHERE id = ?").get(ID) !== null
  );
}

/** Whether the record is kept as the evidence that its launch never executed. */
async function cancelledUnrun(dir: string): Promise<boolean> {
  const [kept] = (await readLaunches(dir)).records;
  const end = kept && endOfRecord(kept, "2026-01-02T00:00:00.000Z");
  return end?.state === "died" && end.executed === false;
}

describe("jig dispatch clear", () => {
  it("keeps an ended record, which the tick settles", async () => {
    const dir = root();
    writeRecord(record(), dir);
    recordExit(
      ID,
      { at: "2026-01-01T01:00:00.000Z", code: 0, signal: null },
      dir,
    );
    expect(await clear(dir)).toBe(2);
    expect(present(dir)).toBe(true);
  });

  const failed = {
    at: "2026-01-01T00:00:01.000Z",
    outcome: "failed" as const,
    detail: "x",
  };

  it("keeps a pending record whose launch can still be retried", async () => {
    const dir = root();
    writeRecord(record({ workspace }), dir);
    expect(await clear(dir)).toBe(2);
    expect(present(dir)).toBe(true);
  });

  it("keeps a pending record after one lost attempt, which can still be replayed", async () => {
    const dir = root();
    writeRecord(record({ workspace, attempts: [failed] }), dir);
    expect(await clear(dir)).toBe(2);
    expect(present(dir)).toBe(true);
  });

  it("clears a pending record whose attempts are spent", async () => {
    const dir = root();
    writeRecord(record({ workspace, attempts: [failed, failed] }), dir);
    expect(await clear(dir)).toBe(0);
    expect(await cancelledUnrun(dir)).toBe(true);
  });

  it("clears a pending record whose last attempt was sent but never claimed", async () => {
    const dir = root();
    writeRecord(
      record({ workspace, attempts: [{ ...failed, outcome: "sent" }] }),
      dir,
    );
    expect(await clear(dir)).toBe(0);
    expect(present(dir)).toBe(false);
  });

  it("clears a pending record that never got a workspace", async () => {
    const dir = root();
    writeRecord(record(), dir);
    expect(await clear(dir)).toBe(0);
    expect(await cancelledUnrun(dir)).toBe(true);
  });

  it("refuses an unreadable record whose claim is alive", async () => {
    const dir = root();
    writeRecord(record(), dir);
    const own = await captureIdentity();
    if (!own.ok) throw new Error(own.failure.reason);
    const claim = { ...own.value, claimedAt: "2026-01-01T00:00:00.000Z" };
    stateDb(dir)
      .query("UPDATE launches SET record = 'not json', claim = ? WHERE id = ?")
      .run(JSON.stringify(claim), ID);
    expect(await clear(dir)).toBe(2);
    expect(present(dir)).toBe(true);
  });

  it("clears an unreadable record that nothing claimed", async () => {
    const dir = root();
    writeRecord(record(), dir);
    stateDb(dir)
      .query("UPDATE launches SET record = 'not json' WHERE id = ?")
      .run(ID);
    expect(await clear(dir)).toBe(0);
    expect(present(dir)).toBe(false);
  });
});

/** Shared claims a cleared launch record settles. */
const spent = [
  { at: "2026-01-01T00:00:01.000Z", outcome: "failed" as const, detail: "x" },
  { at: "2026-01-01T00:00:02.000Z", outcome: "failed" as const, detail: "x" },
];

it("jig dispatch clear ends this host's open launch claim of an unknown drive, and no other", async () => {
  const dir = root();
  writeRecord(record(), dir);
  claimElsewhere(dir);
  const shared = memoryRecords([
    claimOf(50, "drive", { record: ID }),
    claimOf(51, "drive", { record: ID, host: "anotherhost" }),
    claimOf(52, "drive", { record: "20260101T000000Z-bbbbbbbb" }),
  ]);
  const cleared = await run(dir, shared);
  expect(cleared.code).toBe(0);
  expect(present(dir)).toBe(false);
  expect(cleared.out).toMatchObject({
    record: ID,
    cleared: true,
    state: "unknown",
    claims: {
      stage: "drive",
      pr: 7,
      ended: [50],
      released: [],
      unsettled: [],
    },
  });
  expect(shared.calls).toEqual(["list drive 7", "end drive 50"]);
  const ends = shared.claims.map((c) => (c.says.ok ? c.says.value.end : null));
  expect(ends[0]).toMatchObject({ state: "died", reason: CLEARED_REASON });
  expect(ends.slice(1)).toEqual([null, null]);
});

it("jig dispatch clear succeeds for a drive whose launch claim was never posted", async () => {
  const dir = root();
  writeRecord(record(), dir);
  claimElsewhere(dir);
  const shared = memoryRecords();
  const cleared = await run(dir, shared);
  expect(cleared.code).toBe(0);
  expect(cleared.out).toMatchObject({
    claims: { ended: [], released: [], unsettled: [], unobserved: true },
  });
  expect(cleared.err).toContain("lists no drive claim of this launch");
  expect(present(dir)).toBe(false);
});

it("jig dispatch clear withdraws a never-started follow-up's marker, its recorded one included when the listing lags", async () => {
  const dir = root();
  writeRecord(
    record({ action: "followup", workspace, attempts: spent, marker: 61 }),
    dir,
  );
  const shared = memoryRecords([
    claimOf(60, "followup", { record: ID, attempt: 1 }),
  ]);
  const cleared = await run(dir, shared);
  expect(cleared.code).toBe(0);
  expect(cleared.out).toMatchObject({
    state: "pending",
    claims: {
      stage: "followup",
      ended: [],
      released: [60, 61],
      unsettled: [],
    },
  });
  expect(shared.calls).toEqual(["list followup 7", "release 60", "release 61"]);
  expect(shared.claims).toEqual([]);
});

it("jig dispatch clear ends an unknown follow-up's marker, one an older release wrote without its host included", async () => {
  const dir = root();
  writeRecord(record({ action: "followup", marker: 70 }), dir);
  claimElsewhere(dir);
  const shared = memoryRecords([
    claimOf(70, "followup", { record: ID, host: null }),
  ]);
  const cleared = await run(dir, shared);
  expect(cleared.code).toBe(0);
  expect(cleared.out).toMatchObject({
    claims: { stage: "followup", ended: [70], released: [] },
  });
  const c = shared.claims[0];
  expect(c?.says.ok && c.says.value.end?.state).toBe("died");
  expect(c?.says.ok && c.says.value.host).toBe(HOST);
});

it("jig dispatch clear touches no shared record for a pickup or a steward pass", async () => {
  for (const action of ["pickup", "steward"] as const) {
    const dir = root();
    writeRecord(
      record({ action, pr: null, item: action === "pickup" ? "#5" : null }),
      dir,
    );
    const shared = memoryRecords();
    const cleared = await run(dir, shared);
    expect(cleared.code).toBe(0);
    expect(cleared.out).toEqual({
      record: ID,
      cleared: true,
      state: "pending",
    });
    expect(shared.calls).toEqual([]);
    expect(present(dir)).toBe(false);
  }
});

it("jig dispatch clear removes the record but names the claim the forge would not end, with exit 4", async () => {
  const dir = root();
  writeRecord(record(), dir);
  claimElsewhere(dir);
  const shared = memoryRecords([claimOf(50, "drive", { record: ID })]);
  shared.refuseWrites();
  const cleared = await run(dir, shared);
  expect(cleared.code).toBe(4);
  expect(present(dir)).toBe(false);
  expect(cleared.out).toMatchObject({
    cleared: true,
    claims: {
      ended: [],
      unsettled: [expect.stringContaining("claim comment 50")],
    },
  });
  expect(cleared.err).toContain("claim comment 50 could not be written");
  expect(cleared.err).toContain("next --apply tick");
});

it("jig dispatch clear keeps a never-started drive cancelled while the forge will not withdraw its claim", async () => {
  const dir = root();
  writeRecord(record({ workspace, attempts: spent }), dir);
  const shared = memoryRecords([claimOf(50, "drive", { record: ID })]);
  shared.refuseWrites();
  const cleared = await run(dir, shared);
  expect(cleared.code).toBe(4);
  expect(cleared.out).toMatchObject({ cleared: true, kept: "cancelled" });
  expect(cleared.err).toContain("claim comment 50 could not be withdrawn");
  const [kept] = (await readLaunches(dir)).records;
  expect(kept && endOfRecord(kept, "2026-01-02T00:00:00.000Z")).toMatchObject({
    state: "died",
    executed: false,
  });
});

it("jig dispatch clear names a trusted claim that does not read, while ending the ones that do", async () => {
  const dir = root();
  writeRecord(record(), dir);
  claimElsewhere(dir);
  const bad = {
    ...claimOf(55, "drive", {}),
    says: {
      ok: false as const,
      failure: { code: "unreadable" as const, reason: "not a claim" },
    },
  };
  const shared = memoryRecords([claimOf(50, "drive", { record: ID }), bad]);
  const cleared = await run(dir, shared);
  expect(cleared.code).toBe(4);
  expect(cleared.out).toMatchObject({ claims: { ended: [50] } });
  expect(cleared.err).toContain("comment 55 by maintainer) does not read");
});

it("jig dispatch clear ends the claim of a record that does not read, from its row's columns", async () => {
  const dir = root();
  writeRecord(record(), dir);
  stateDb(dir)
    .query("UPDATE launches SET record = 'not json' WHERE id = ?")
    .run(ID);
  const shared = memoryRecords([claimOf(50, "drive", { record: ID })]);
  const cleared = await run(dir, shared);
  expect(cleared.code).toBe(0);
  expect(cleared.out).toMatchObject({
    state: "unreadable",
    claims: { stage: "drive", pr: 7, ended: [50], released: [] },
  });
  expect(present(dir)).toBe(false);
});

it("jig dispatch clear ends a launch answered as started that never claimed its record, never withdrawing it", async () => {
  const dir = root();
  const sent = {
    at: "2026-01-01T00:00:01.000Z",
    outcome: "sent" as const,
    detail: "x",
  };
  writeRecord(record({ workspace, attempts: [sent] }), dir);
  const shared = memoryRecords([claimOf(50, "drive", { record: ID })]);
  const cleared = await run(dir, shared);
  expect(cleared.code).toBe(0);
  expect(cleared.out).toMatchObject({
    state: "pending",
    claims: { ended: [50], released: [] },
  });
});

it("jig dispatch clear names a started follow-up's marker the listing does not show yet", async () => {
  const dir = root();
  writeRecord(record({ action: "followup", marker: 80 }), dir);
  claimElsewhere(dir);
  const cleared = await run(dir, memoryRecords());
  expect(cleared.code).toBe(4);
  expect(present(dir)).toBe(false);
  expect(cleared.err).toContain("marker comment 80 is not in the listing yet");
});

it("jig dispatch clear names the claims it could not read", async () => {
  const dir = root();
  writeRecord(record(), dir);
  claimElsewhere(dir);
  const shared = memoryRecords([claimOf(50, "drive", { record: ID })]);
  shared.refuseReads();
  const cleared = await run(dir, shared);
  expect(cleared.code).toBe(4);
  expect(present(dir)).toBe(false);
  expect(cleared.err).toContain("its drive claims could not be read");
});

it("jig dispatch clear keeps a never-started drive cancelled and unsettled when its listing shows no claim", async () => {
  const dir = root();
  writeRecord(record({ workspace, attempts: spent }), dir);
  const cleared = await run(dir);
  expect(cleared.code).toBe(0);
  expect(cleared.out).toMatchObject({
    kept: "cancelled",
    claims: { released: [], unobserved: true },
  });
  expect(await cancelledUnrun(dir)).toBe(true);
  expect(settledEnds(dir).has(ID)).toBe(false);
});

it("jig dispatch clear keeps a never-started drive cancelled for the retention once it withdrew its listed claim", async () => {
  const dir = root();
  writeRecord(record({ workspace, attempts: spent }), dir);
  const shared = memoryRecords([claimOf(50, "drive", { record: ID })]);
  const cleared = await run(dir, shared);
  expect(cleared.code).toBe(0);
  expect(cleared.out).toMatchObject({
    kept: "cancelled",
    claims: { released: [50], unsettled: [] },
  });
  expect(await cancelledUnrun(dir)).toBe(true);
  expect(settledEnds(dir).has(ID)).toBe(true);
});
