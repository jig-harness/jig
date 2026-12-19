/**
 * dispatch --apply: a silent drive whose driver no launch record or claim
 * started, armed by hand in another clone on this host. Where this host
 * shows that driver's run ended it is taken over, once per ledger facts;
 * where its driver still runs, or its clone is on another host, a person is
 * told, once. A takeover drive.ts refuses as a usage error is not launched
 * again on the same ledger facts: a person is told once, with its message.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { bootId } from "../../shared/liveness.ts";
import {
  currentIso,
  currentMs,
  isoFromMs,
  parseMs,
} from "../../shared/time.ts";
import { claimBody } from "../../shared/records/forge-claims.ts";
import { localWriter } from "../../shared/records/writer.ts";
import { forgeComment } from "../../shared/__tests__/ledger-forge-fixtures.ts";
import { REARM_REQUEST } from "../lib/rearm-binding.ts";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeDriverRecord } from "../../skills/drive-pr/scripts/lib/ledger-stop.ts";
import type { Ledger } from "../../skills/drive-pr/scripts/lib/state/ledger.ts";
import { hostLabel } from "../../skills/drive-pr/scripts/lib/state/ledger-mirror.ts";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { readRecord } from "../lib/launches.ts";
import { existingStateDb } from "../lib/state.ts";
import type { TickReceipt } from "../receipts.ts";
import {
  ledgerComment,
  openPr,
  SLUG,
  stoppedLedger,
  type World,
  world,
} from "./fixtures.ts";
import {
  account,
  claimed,
  dispatchState,
  driveRuns,
  earlierRecord,
  exitWritten,
  machineFile,
  waitFor,
} from "./launch-fixtures.ts";
import { withOrigin } from "./pickup-fixtures.ts";

/** The other clone on this host the drive was armed in by hand. */
const CLONE = "0123456789abcdef";
/** Relative to now, so the launch records stay inside the retention window the dispatcher reads. */
const STARTED = isoFromMs(currentMs() - 2 * 86_400_000);
/** One hour before the driver started: the launch that started it was claimed then. */
const OWNER_CLAIMED = isoFromMs(currentMs() - 2 * 86_400_000 - 3_600_000);

let current: World | null = null;
let sleeper: Bun.Subprocess | null = null;
afterEach(async () => {
  sleeper?.kill("SIGKILL");
  if (sleeper !== null) await sleeper.exited;
  sleeper = null;
  current?.close();
  current = null;
});

/** PR #7's ledger: running, its heartbeat long past the lease window, its driver in clone `clone`. */
function silent(clone: string): Ledger {
  const ledger = stoppedLedger(7, undefined);
  ledger.driver = {
    ...ledger.driver,
    clone,
    started: STARTED,
    recoveryVersion: 1,
    position: 0,
    state: "running",
  };
  return ledger;
}

/** PR #7's ledger: running, its heartbeat a minute old, inside the lease window, its driver in clone `clone`. */
function fresh(clone: string): Ledger {
  const ledger = silent(clone);
  ledger.driver.heartbeat = isoFromMs(currentMs() - 60_000);
  return ledger;
}

/** PR #7, its drive silent in `clone` (or as `ledger` says), whose run this host's drive database records with `pid`. */
function fixture(
  clone: string,
  pid: number,
  ledger: (clone: string) => Ledger = silent,
): World {
  const w = world();
  current = w;
  w.setConfig(
    `issue_tracker:\n  adapter: github\n  github:\n    repository: ${SLUG}\n`,
  );
  withOrigin(w);
  w.setPrs("open", [openPr(7, "feature/7")]);
  w.setComments(7, [ledgerComment(701, ledger(clone))]);
  const ws = join(w.root, "ws-7");
  mkdirSync(ws, { recursive: true });
  w.setWorkspaces([{ branch: "feature/7", linkedPR: 7, path: ws }]);
  const stateDir = join(w.env.DRIVE_PR_STATE_DIR as string, CLONE);
  mkdirSync(stateDir, { recursive: true });
  // The hand-armed driver released its locks; whether its pid still runs is what this host shows.
  writeDriverRecord(stateDir, "7", {
    worktree: join(w.root, "hand-armed"),
    started: STARTED,
    pid,
    host: hostname(),
    released: true,
  });
  machineFile(w, [account(w, "a", "a@example.com")], {}, ["rearm", "notify"]);
  return w;
}

/** A pid no process holds any more. */
async function deadPid(): Promise<number> {
  const child = Bun.spawn([process.execPath, "-e", ""], {
    stdout: "ignore",
    stderr: "ignore",
  });
  await child.exited;
  return child.pid;
}

async function tick(w: World): Promise<TickReceipt> {
  const r = await w.dispatch(["--apply", "--json"]);
  expectSpawnExit(r, 0);
  return JSON.parse(r.stdout) as TickReceipt;
}

const launches = (r: TickReceipt) => r.repos[0]?.launches ?? [];
const notified = (r: TickReceipt) =>
  (r.repos[0]?.notifications ?? []).map((n) => [n.target, n.cause, n.outcome]);

/** An ended launch record of this machine on PR #7, claimed at `claimedAt`, acting on `facts`. */
function ended(w: World, id: string, claimedAt: string, facts: string): void {
  earlierRecord(w, { id, account: "a", facts, createdAt: claimedAt });
  claimed(
    w,
    id,
    {
      hostId: "",
      host: hostname(),
      bootId: bootId(),
      pid: 1,
      start: "x",
      claimedAt,
    },
    0,
    // Ended after the driver's run began, as a launch that started it did.
    isoFromMs(parseMs(claimedAt) + 2 * 3_600_000),
  );
}

describe("jig dispatch and a silent driver a launch started, which this host shows gone", () => {
  it("plans its takeover from its launch record, outside the recovery budget, even with the budget spent", async () => {
    const w = fixture(`${CLONE}@${hostLabel()}`, await deadPid());
    // This machine's record started the driver: the run began after its claim, before its exit.
    const owner = "20261030T190000Z-aaaaaaaa";
    ended(w, owner, OWNER_CLAIMED, "generation 2, exit null, heartbeat x");
    const plan = async () => {
      const r = await w.dispatch(["--json"]);
      expectSpawnExit(r, 0);
      return (JSON.parse(r.stdout) as TickReceipt).repos[0]?.actions ?? [];
    };
    const [takeover] = await plan();
    expect(takeover).toMatchObject({ stage: "rearm", takeover: owner });
    expect(takeover?.takeoverGone).toBeUndefined();
    expect(takeover?.facts?.startsWith("recovery: ")).toBe(false);

    // Three recovery re-drives in the hour leave the attributed takeover alone.
    const now = Date.now();
    for (const n of [1, 2, 3])
      ended(
        w,
        `20261030T21000${n}Z-bbbbbbb${n}`,
        new Date(now - n * 60_000).toISOString(),
        `recovery: generation ${n}, exit 15, heartbeat y`,
      );
    const [still] = await plan();
    expect(still).toMatchObject({ stage: "rearm", takeover: owner });
    expect(still?.reason).not.toContain("repeated recovery re-drives");
  }, 90_000);
});

describe("jig dispatch --apply and a silent driver no launch started", () => {
  it("takes it over where this host shows its run ended, once per ledger facts", async () => {
    const w = fixture(`${CLONE}@${hostLabel()}`, await deadPid());
    const first = await tick(w);
    const [launched] = launches(first);
    expect(launched).toMatchObject({ action: "takeover", outcome: "launched" });
    expect(first.repos[0]?.actions[0]?.reason).toContain(
      "no launch started its driver, and this host shows its run ended (its driver released its locks, and its pid",
    );
    const record = launched?.record ?? "";
    await waitFor("the takeover's exit", () => exitWritten(w, record));
    expect(driveRuns(w)[0]?.argv).toContain("--take-over");
    // The takeover draws on the pull request's recovery budget.
    expect(
      readRecord(record, dispatchState(w))?.facts.startsWith("recovery: "),
    ).toBe(true);

    // The takeover ended and left the ledger as it was: a person is told.
    const second = await tick(w);
    expect(launches(second)).toEqual([]);
    expect(notified(second)).toEqual([["PR #7", "needs-person", "sent"]]);
    expect(second.repos[0]?.actions[0]?.notice?.text).toContain(
      `launch record ${record} already took it over on these ledger facts`,
    );
  }, 180_000);

  it("keeps a settled takeover settled when the doctor reads its holder dead", async () => {
    const w = fixture(`${CLONE}@${hostLabel()}`, await deadPid());
    const [launched] = launches(await tick(w));
    await waitFor("the takeover's exit", () =>
      exitWritten(w, launched?.record ?? ""),
    );
    writeFileSync(
      join(w.dir, "doctor.json"),
      JSON.stringify({
        stateDir: "/state",
        rows: [
          {
            kind: "pr",
            key: "7",
            state: "stale",
            doctor: {
              verdict: "DEAD",
              reason: "its process is gone",
              recovery: null,
            },
          },
        ],
      }),
    );
    const second = await tick(w);
    expect(launches(second)).toEqual([]);
    expect(notified(second)).toEqual([["PR #7", "needs-person", "sent"]]);
    expect(second.repos[0]?.actions[0]?.takeoverHolder).toBeUndefined();
  }, 180_000);

  it("does not take a silent drive over again after a takeover the doctor's reading started ended", async () => {
    const w = fixture(`${CLONE}@ffffffffffffffff`, await deadPid());
    writeFileSync(
      join(w.dir, "doctor.json"),
      JSON.stringify({
        stateDir: "/state",
        rows: [
          {
            kind: "pr",
            key: "7",
            state: "stale",
            doctor: {
              verdict: "DEAD",
              reason: "its process is gone",
              recovery: null,
            },
          },
        ],
      }),
    );
    const [launched] = launches(await tick(w));
    expect(launched).toBeDefined();
    await waitFor("the takeover's exit", () =>
      exitWritten(w, launched?.record ?? ""),
    );
    const second = await tick(w);
    expect(launches(second)).toEqual([]);
    expect(notified(second)).toEqual([["PR #7", "needs-person", "sent"]]);
  }, 180_000);

  it("tells a person, and does not take it over, while its driver's pid still runs", async () => {
    sleeper = Bun.spawn(
      [process.execPath, "-e", "setInterval(() => {}, 1000)"],
      { stdout: "ignore", stderr: "ignore" },
    );
    const w = fixture(`${CLONE}@${hostLabel()}`, sleeper.pid);
    const r = await tick(w);
    expect(launches(r)).toEqual([]);
    expect(notified(r)).toEqual([["PR #7", "needs-person", "sent"]]);
    expect(r.repos[0]?.actions[0]?.evidence).toMatchObject({
      driverGone: false,
      driverCheck: expect.stringContaining("still runs"),
    });
    expect(driveRuns(w)).toEqual([]);
  }, 90_000);

  it("tells a person once, and does not take it over, when its driver's clone is on another host", async () => {
    const w = fixture(`${CLONE}@ffffffffffffffff`, await deadPid());
    const r = await tick(w);
    expect(launches(r)).toEqual([]);
    expect(notified(r)).toEqual([["PR #7", "needs-person", "sent"]]);
    expect(r.repos[0]?.actions[0]?.evidence?.driverCheck).toContain(
      "is not on this host",
    );
    const again = await tick(w);
    expect(launches(again)).toEqual([]);
    expect(notified(again)).toEqual([["PR #7", "needs-person", "suppressed"]]);
    expect(driveRuns(w)).toEqual([]);
  }, 90_000);
});

describe("jig dispatch and a running ledger inside the lease window whose driver this host shows gone", () => {
  const plan = async (w: World) => {
    const r = await w.dispatch(["--json"]);
    expectSpawnExit(r, 0);
    return (JSON.parse(r.stdout) as TickReceipt).repos[0];
  };

  it("takes it over without waiting for its heartbeat to lapse", async () => {
    const w = fixture(`${CLONE}@${hostLabel()}`, await deadPid(), fresh);
    const [launched] = launches(await tick(w));
    expect(launched).toMatchObject({ action: "takeover", outcome: "launched" });
    const record = launched?.record ?? "";
    await waitFor("the takeover's exit", () => exitWritten(w, record));
    expect(driveRuns(w)[0]?.argv).toContain("--take-over");
  }, 120_000);

  /** A heartbeat ten minutes old from a driver that beat every three. */
  const lapsed = (clone: string): Ledger => {
    const ledger = fresh(clone);
    ledger.driver.heartbeat = isoFromMs(currentMs() - 10 * 60_000);
    ledger.driver.beatSeconds = 180;
    return ledger;
  };

  it("plans a lapsed one's takeover once a person asks for its drive, although this host cannot show its driver gone", async () => {
    const clone = `${CLONE}@${hostLabel()}`;
    const w = fixture(clone, await deadPid(), lapsed);
    unshown(w, await deadPid());
    expect((await plan(w))?.actions[0]?.takeoverGone).toBeUndefined();
    requested(w, clone, lapsed);
    const [takeover] = (await plan(w))?.actions ?? [];
    expect(takeover).toMatchObject({
      stage: "rearm",
      target: "PR #7",
      takeoverGone: expect.stringContaining("past the 9-min lease window"),
    });
    // The launch itself stays bound to the tree that driver worked.
    expect(launches(await tick(w))).toEqual([
      expect.objectContaining({ action: "takeover" }),
    ]);
  }, 120_000);

  it("leaves a lapsed one of another host to that host's dispatcher, naming the takeover a person can run", async () => {
    const clone = `${CLONE}@ffffffffffffffff`;
    const w = fixture(clone, await deadPid(), lapsed);
    requested(w, clone, lapsed);
    const receipt = await tick(w);
    expect(launches(receipt)).toEqual([]);
    expect(receipt.repos[0]?.quiet).toContainEqual(
      expect.objectContaining({
        target: "PR #7",
        class: "silent",
        why: expect.stringContaining("drive.ts --take-over"),
      }),
    );
  }, 90_000);

  /** Record the driver as one that released nothing and left no observation, so this host cannot show its run ended. */
  function unshown(w: World, pid: number): void {
    writeDriverRecord(join(w.env.DRIVE_PR_STATE_DIR as string, CLONE), "7", {
      worktree: join(w.root, "hand-armed"),
      started: STARTED,
      pid,
      host: hostname(),
    });
  }

  /** PR #7's running ledger in `clone`, its heartbeat fresh unless `of` says, with a person's rearm request bound to it and its label on. */
  function requested(
    w: World,
    clone: string,
    of: (clone: string) => Ledger = fresh,
  ): void {
    w.setConfig(
      `dispatch:\n  labels: {enabled: true}\nissue_tracker:\n  adapter: github\n  github:\n    repository: ${SLUG}\n`,
    );
    w.setPrs("open", [
      { ...openPr(7, "feature/7"), labels: [{ name: "jig:rearm" }] },
    ]);
    const ledger = of(clone);
    w.setComments(7, [
      ledgerComment(701, ledger),
      forgeComment(
        702,
        claimBody(REARM_REQUEST, {
          key: "rearm",
          generation: ledger.generation,
          writer: localWriter("forge", "maintainer"),
          at: currentIso(),
          payload: { label: "jig:rearm", stopComment: 701 },
          text: "",
        }),
        "maintainer",
        "MEMBER",
      ),
    ]);
  }

  it("binds a person's rearm request to it and plans the re-arm", async () => {
    const clone = `${CLONE}@${hostLabel()}`;
    const w = fixture(clone, await deadPid(), fresh);
    requested(w, clone);
    const [rearm] = (await plan(w))?.actions ?? [];
    expect(rearm).toMatchObject({ stage: "rearm", target: "PR #7" });
    expect(rearm?.takeoverGone).toBeUndefined();
    expect(rearm?.evidence).toMatchObject({ rearm: true });
  }, 90_000);

  it("keeps a rearm request bound to it waiting, its label on, while this host cannot show its driver gone", async () => {
    const clone = `${CLONE}@${hostLabel()}`;
    const w = fixture(clone, await deadPid(), fresh);
    unshown(w, await deadPid());
    requested(w, clone);
    const receipt = await tick(w);
    expect(launches(receipt)).toEqual([]);
    const drive = receipt.repos[0];
    expect(JSON.stringify(drive?.records ?? [])).not.toContain(
      "removed jig:rearm",
    );
    expect(drive?.labels?.commands).toContainEqual(
      expect.objectContaining({
        command: "rearm",
        note: expect.stringContaining("left no complete observation"),
      }),
    );
  }, 90_000);

  it("keeps it driven, and plans nothing, while its driver's pid still runs", async () => {
    sleeper = Bun.spawn(
      [process.execPath, "-e", "setInterval(() => {}, 1000)"],
      { stdout: "ignore", stderr: "ignore" },
    );
    const w = fixture(`${CLONE}@${hostLabel()}`, sleeper.pid, fresh);
    const report = await plan(w);
    expect(report?.actions).toEqual([]);
    expect(report?.quiet).toContainEqual(
      expect.objectContaining({ target: "PR #7", class: "driven" }),
    );
  }, 90_000);
});

describe("jig dispatch --apply and a takeover drive.ts refuses as a usage error", () => {
  it("does not launch it again on the same ledger facts, and tells a person once with the drive's message", async () => {
    const w = fixture(`${CLONE}@${hostLabel()}`, await deadPid());
    // This machine's re-arm started the driver, and ended without its stop on the ledger.
    ended(
      w,
      "20261030T190000Z-aaaaaaaa",
      OWNER_CLAIMED,
      "generation 2, exit null, heartbeat x",
    );
    const said =
      "drive.ts --take-over: no driver holds PR #7's lock, and its drive ledger names no running driver in another clone, so there is nothing to take over.";
    writeFileSync(
      join(w.dir, "drive-exit"),
      String(DRIVE_EXIT.UNSUPPORTED_CLI),
    );
    writeFileSync(
      join(w.dir, "drive-stderr"),
      `pass model: chosen by the pass command\n${said}\nRe-arm it without --take-over.\n`,
    );
    const [launched] = launches(await tick(w));
    expect(launched).toMatchObject({ action: "takeover", outcome: "launched" });
    const record = launched?.record ?? "";
    await waitFor("the takeover's exit", () => exitWritten(w, record));
    expect(driveRuns(w)[0]?.argv).toContain("--take-over");
    // The wrapper kept the drive's message on the exit.
    const row = existingStateDb(dispatchState(w))
      ?.query("SELECT exit FROM launches WHERE id = ?")
      .get(record) as { exit: string } | null | undefined;
    expect(JSON.parse(row?.exit ?? "{}").usage).toBe(
      `${said} Re-arm it without --take-over.`,
    );

    const second = await tick(w);
    expect(launches(second)).toEqual([]);
    expect(notified(second)).toEqual([["PR #7", "needs-person", "sent"]]);
    expect(second.repos[0]?.actions[0]?.notice?.text).toContain(said);

    const third = await tick(w);
    expect(launches(third)).toEqual([]);
    expect(notified(third)).toEqual([["PR #7", "needs-person", "suppressed"]]);
    expect(driveRuns(w)).toHaveLength(1);
  }, 180_000);
});
