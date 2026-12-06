/**
 * A drive launch (a re-arm or a takeover) whose wrapper, supervisor and
 * stage child are all judged gone on this host, held only for want of a
 * cleanup witness: it reads as died, and gives its account's slot back, once
 * this host also shows no live driver holding its pull request and no
 * process working in its workspace. A live process of its own, a live
 * driver, a process in its workspace, or a read that fails keeps it holding.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureIdentity, thisHost } from "../../shared/liveness.ts";
import { failed, ok } from "../../shared/outcome.ts";
import type { CwdScan } from "../../shared/process-cwd.ts";
import { holdingRecords } from "../lib/accounts.ts";
import {
  DRIVE_GONE,
  type HostWitness,
  witnessDriveDeaths,
} from "../lib/launch-drive-gone.ts";
import { claimState, uncertainStage } from "../lib/launch-supervision.ts";
import {
  claimRecord,
  holds,
  inspectRow,
  type LaunchClaim,
  type LaunchRecord,
  readLaunches,
  writeRecord,
} from "../lib/launches.ts";
import { closeStateDb } from "../lib/state.ts";
import type { HostDriver } from "../lib/host-drivers.ts";

const ID = "20261205T090000Z-aaaaaaaa";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    closeStateDb(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

/** This process's identity, as a wrapper would have claimed it. */
async function ownIdentity(): Promise<LaunchClaim> {
  const captured = await captureIdentity();
  if (!captured.ok) throw new Error(captured.failure.reason);
  return { ...captured.value, claimedAt: "2026-12-05T09:00:01.000Z" };
}

/** A process identity of this host and boot that no process holds. */
async function deadIdentity(): Promise<LaunchClaim> {
  return { ...(await ownIdentity()), pid: 2147483647 };
}

/** A state root holding one drive launch of PR #7 in `workspace`, claimed by `claim`. */
function launchRoot(
  claim: LaunchClaim,
  fields: Partial<LaunchRecord> = {},
): { root: string; workspace: string } {
  const root = mkdtempSync(join(tmpdir(), "jig-dead-drive-launch-"));
  dirs.push(root);
  const workspace = join(root, "ws-7");
  const record: LaunchRecord = {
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
    facts: "generation 1, exit null, heartbeat x",
    createdAt: "2026-12-05T09:00:00.000Z",
    workspace: { id: "ws-7", path: workspace },
    attempts: [],
    item: null,
    agentId: null,
    model: null,
    effort: null,
    released: false,
    command: null,
    marker: null,
    ...fields,
  };
  writeRecord(record, root);
  expect(claimRecord(ID, claim, root)).toBe(true);
  return { root, workspace };
}

/** A headless stage whose wrapper, supervisor and child are all `process`. */
function supervised(process: LaunchClaim): LaunchClaim {
  return { ...process, supervision: { supervisor: process, child: process } };
}

/** A live driver of PR `pr` working `worktree`. */
function driver(pr: number, worktree: string): HostDriver {
  return {
    clone: "0123456789abcdef",
    pr,
    pid: 4242,
    host: "h",
    worktree,
    log: null,
    since: "2026-12-05T09:00:05.000Z",
    identity: null,
    vendor: null,
  };
}

/** What the host shows, as a test sets it, and how often each read ran. */
function witness(
  over: { drivers?: HostDriver[] | null; scan?: CwdScan } = {},
): HostWitness & { reads: { drivers: number; scan: number } } {
  const reads = { drivers: 0, scan: 0 };
  return {
    reads,
    drivers: () => {
      reads.drivers += 1;
      return over.drivers === null
        ? failed("unreadable", "the drive's database could not be read")
        : ok(over.drivers ?? []);
    },
    scan: () => {
      reads.scan += 1;
      return Promise.resolve(over.scan ?? { entries: [], blocked: null });
    },
  };
}

describe("a drive launch whose recorded processes are all gone on this host", () => {
  it("reads as died and gives its account's slot back where no driver holds its pull request and no process works in its workspace", async () => {
    const { root } = launchRoot(supervised(await deadIdentity()));
    const seen = witness();
    const { records } = await readLaunches(root, thisHost(), undefined, seen);
    expect(records[0]?.state).toMatchObject({
      kind: "died",
      reason: DRIVE_GONE,
    });
    expect(holdingRecords(records).size).toBe(0);
    expect(seen.reads).toEqual({ drivers: 1, scan: 1 });
  });

  it("reads as died when its stage's cleanup was recorded unconfirmed, on the same evidence", async () => {
    const { root } = launchRoot(supervised(await deadIdentity()));
    uncertainStage(ID, root);
    const { records } = await readLaunches(
      root,
      thisHost(),
      undefined,
      witness(),
    );
    expect(records[0]?.state).toMatchObject({
      kind: "died",
      reason: DRIVE_GONE,
    });
    expect(holdingRecords(records).size).toBe(0);
  });

  it("reads the same way when `jig dispatch clear` inspects the record", async () => {
    const { root } = launchRoot(supervised(await deadIdentity()));
    uncertainStage(ID, root);
    const row = await inspectRow(ID, root, 5, witness());
    expect(row?.state).toMatchObject({ kind: "died", reason: DRIVE_GONE });
  });

  it("keeps holding while a live driver holds its pull request or works its workspace", async () => {
    const { root, workspace } = launchRoot(supervised(await deadIdentity()));
    uncertainStage(ID, root);
    for (const live of [driver(7, "/elsewhere"), driver(8, workspace)]) {
      const { records } = await readLaunches(
        root,
        thisHost(),
        undefined,
        witness({ drivers: [live] }),
      );
      expect(records[0]?.state).toMatchObject({
        kind: "unknown",
        reason: expect.stringContaining(
          `its drive may still run: driver pid 4242 of pull request ${live.pr} works ${live.worktree}`,
        ),
      });
      expect(holdingRecords(records).size).toBe(1);
    }
  });

  it("keeps holding while a process works in its workspace", async () => {
    const { root, workspace } = launchRoot(supervised(await deadIdentity()));
    const busy: CwdScan = {
      entries: [
        {
          pid: "99",
          names: [join(workspace, "sub")],
          unread: false,
          partial: false,
        },
      ],
      blocked: null,
    };
    const { records } = await readLaunches(
      root,
      thisHost(),
      undefined,
      witness({ scan: busy }),
    );
    expect(records[0]?.state).toMatchObject({
      kind: "unknown",
      reason: expect.stringContaining(
        "its drive may still run: process 99 works in its workspace",
      ),
    });
    expect(holdingRecords(records).size).toBe(1);
  });

  it("keeps holding when the live drivers or the working directories cannot be read, and says why", async () => {
    const { root } = launchRoot(supervised(await deadIdentity()));
    uncertainStage(ID, root);
    for (const [unread, why] of [
      [witness({ drivers: null }), "the drive's database could not be read"],
      [
        witness({ scan: { unknown: "the process listing failed" } }),
        "the process listing failed",
      ],
      [
        witness({
          scan: { entries: [], blocked: "process 12's directory is hidden" },
        }),
        "process 12's directory is hidden",
      ],
    ] as const) {
      const { records } = await readLaunches(
        root,
        thisHost(),
        undefined,
        unread,
      );
      expect(records[0]?.state).toMatchObject({
        kind: "unknown",
        reason: expect.stringContaining(
          `the stage cleanup could not be confirmed; whether its drive ended could not be read: ${why}`,
        ),
      });
      expect(holdingRecords(records).size).toBe(1);
    }
  });

  it("keeps holding a launch whose process table cannot be read, without reading the host", async () => {
    const dead = supervised(await deadIdentity());
    const { root } = launchRoot(dead);
    const { records } = await readLaunches(root);
    const record = records[0]?.record as LaunchRecord;
    const unread = { record, state: claimState(dead, null, thisHost()) };
    const seen = witness();
    const [read] = await witnessDriveDeaths(
      [{ ...unread, result: null }],
      seen,
    );
    expect(read?.state.kind).toBe("unknown");
    expect(read !== undefined && holds(read.state)).toBe(true);
    expect(seen.reads).toEqual({ drivers: 0, scan: 0 });
  });

  it("keeps a launch whose own stage process still runs alive, and reads the host only for a candidate", async () => {
    const own = await ownIdentity();
    const { root } = launchRoot({
      ...(await deadIdentity()),
      supervision: { supervisor: own, child: own },
    });
    const seen = witness();
    const { records } = await readLaunches(root, thisHost(), undefined, seen);
    expect(records[0]?.state.kind).toBe("unknown");
    expect(holdingRecords(records).size).toBe(1);
    expect(seen.reads).toEqual({ drivers: 0, scan: 0 });
    const alive = launchRoot(supervised(own));
    const read = await readLaunches(alive.root, thisHost(), undefined, seen);
    expect(read.records[0]?.state.kind).toBe("alive");
    expect(seen.reads).toEqual({ drivers: 0, scan: 0 });
  });

  it("leaves a drive launch with no workspace, and any other launch, as it was", async () => {
    const dead = supervised(await deadIdentity());
    for (const fields of [
      { workspace: null },
      { action: "followup" as const, pr: 7 },
    ]) {
      const { root } = launchRoot(dead, fields);
      const seen = witness();
      const { records } = await readLaunches(root, thisHost(), undefined, seen);
      expect(records[0]?.state.kind).toBe("unknown");
      expect(seen.reads).toEqual({ drivers: 0, scan: 0 });
    }
  });
});
