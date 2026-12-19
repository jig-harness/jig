/**
 * dispatch --apply: re-arms and takeovers launched within each account's
 * cap, through the wrapper, over the fake forge and a fake `orca` whose
 * terminals run their command, with a fake drive in place of `drive.ts`.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { processTable } from "../../shared/process-table.ts";
import { type RunTab, readRunTabs } from "../../shared/orca-tabs.ts";
import { bootId } from "../../shared/liveness.ts";
import { readRecord } from "../lib/launches.ts";
import { writeWall } from "../lib/walls.ts";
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
  driveRuns,
  earlierRecord,
  exitWritten,
  machineFile,
  recordIds,
  dispatchState,
  terminalCreates,
  waitFor,
} from "./launch-fixtures.ts";
import { passPrompt } from "../../skills/drive-pr/scripts/lib/pass-command.ts";

const CONFIG = `issue_tracker:
  adapter: github
  github:
    repository: ${SLUG}
`;

const HEAD = "feature/7-parked";
/** The drive's flags and pass, under the drive's default pass deadline the tick admitted it with. */
const PASS = [
  "--bots-only",
  "--pass-timeout",
  "5400",
  "--",
  "claude",
  "-p",
  passPrompt("claude", 7),
];

let current: World | null = null;
const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const clean of cleanups.splice(0)) clean();
  current?.close();
  current = null;
});

/** A quota-parked PR #7 whose workspace exists, and accounts a and b. */
function fixture(): { w: World; ws: string } {
  const w = world();
  current = w;
  w.setConfig(CONFIG);
  w.setPrs("open", [openPr(7, HEAD)]);
  w.setComments(7, [ledgerComment(701, stoppedLedger(7, 16))]);
  const ws = join(w.root, "ws-7");
  mkdirSync(ws, { recursive: true });
  w.setWorkspaces([{ branch: HEAD, linkedPR: 7, path: ws }]);
  return { w, ws };
}

async function tick(w: World): Promise<TickReceipt> {
  const r = await w.dispatch(["--apply", "--json"]);
  expectSpawnExit(r, 0);
  return JSON.parse(r.stdout) as TickReceipt;
}

const launches = (r: TickReceipt) => r.repos[0]?.launches ?? [];

/** Every `orca terminal close` the fake Orca answered, by its arguments. */
function tabCloses(w: World): string[][] {
  const path = join(w.dir, "orca-calls.log");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[])
    .filter((args) => args[0] === "terminal" && args[1] === "close");
}

/** The run tabs recorded under the child's home. */
function runTabs(w: World): RunTab[] {
  return readRunTabs(join(w.home, ".local", "state", "jig", "orca-tabs"));
}

/** A launch whose tab runs in a shell that outlives the wrapper; returns the launch record's id. */
async function launchInShell(w: World): Promise<string> {
  writeFileSync(join(w.dir, "orca-terminal-shell"), "");
  const receipt = await tick(w);
  const record = launches(receipt)[0]?.record ?? "";
  expect(launches(receipt)[0]?.outcome).toBe("launched");
  const [tab] = runTabs(w);
  expect(tab?.subject).toBe("pr:7");
  expect(tab?.launch).toBe(record);
  cleanups.push(() => {
    try {
      process.kill(tab?.shellPid ?? 0);
    } catch {
      // Already closed.
    }
  });
  await waitFor("the exit", () => exitWritten(w, record));
  return record;
}

describe("the re-arm's terminal tab", () => {
  it("is closed through Orca once the drive converges", async () => {
    const { w } = fixture();
    machineFile(w, [account(w, "a", "a@example.com")]);
    await launchInShell(w);
    await waitFor("the tab's close", () => tabCloses(w).length === 1);
    expect(tabCloses(w)).toEqual([
      ["terminal", "close", "--terminal", "term-1", "--json"],
    ]);
    await waitFor("the record dropped", () => runTabs(w).length === 0);
  });

  for (const [ending, exit] of [
    ["the drive parks for a person", "8"],
    ["the drive fails", "1"],
  ] as const)
    it(`is closed as well when ${ending}: the report keeps what it showed`, async () => {
      const { w } = fixture();
      machineFile(w, [account(w, "a", "a@example.com")]);
      writeFileSync(join(w.dir, "drive-exit"), exit);
      await launchInShell(w);
      await waitFor("the tab's close", () => tabCloses(w).length === 1);
      expect(readFileSync(join(w.dir, "terminal.log"), "utf8")).not.toContain(
        "stays open",
      );
      await waitFor("the record dropped", () => runTabs(w).length === 0);
    });
});

describe("jig dispatch --apply launches re-arms within account caps", () => {
  it("re-arms a drive quota-parked on account a on account b, in one tick", async () => {
    const { w, ws } = fixture();
    const a = account(w, "a", "a@example.com");
    const b = account(w, "b", "b@example.com");
    machineFile(w, [a, b]);
    earlierRecord(w, { id: "20261030T200000Z-aaaaaaaa", account: "a" });
    claimed(
      w,
      "20261030T200000Z-aaaaaaaa",
      {
        hostId: "",
        host: hostname(),
        bootId: bootId(),
        pid: 1,
        start: "x",
        claimedAt: "2026-10-30T20:00:00.000Z",
      },
      16,
    );
    writeWall(
      { account: "a", resetAt: "2099-01-01T00:00:00.000Z", source: "test" },
      dispatchState(w),
    );
    // The latest record bills b, so the turn comes to a first: only the wall keeps it off a.
    earlierRecord(w, {
      id: "20261030T203000Z-eeeeeeee",
      account: "b",
      pr: 8,
      createdAt: "2026-10-30T20:30:00.000Z",
    });
    claimed(
      w,
      "20261030T203000Z-eeeeeeee",
      {
        hostId: "",
        host: hostname(),
        bootId: bootId(),
        pid: 1,
        start: "x",
        claimedAt: "2026-10-30T20:30:00.000Z",
      },
      0,
    );
    w.env.CLAUDE_CODE_OAUTH_TOKEN = "a-token-for-another-account";

    const receipt = await tick(w);
    const [launched] = launches(receipt);
    expect(launched?.outcome).toBe("launched");
    expect(launched?.account).toBe("b");
    await waitFor("the drive", () => driveRuns(w).length === 1);
    const [run] = driveRuns(w);
    expect(run?.argv).toEqual(["7", ...PASS]);
    expect(run?.configDir).toBe(b.dir);
    expect(run?.token).toBeNull();
    // A session the line started carries its launch record, so `jig send` refuses it a person's commands.
    expect(run?.launch).toBe(launched?.record);
    expect(realpathSync(run?.cwd ?? "")).toBe(realpathSync(ws));
    await waitFor("the exit", () => exitWritten(w, launched?.record ?? ""));
  });

  it("runs a re-arm under its account's pass_timeout", async () => {
    const { w } = fixture();
    machineFile(w, [
      { ...account(w, "a", "a@example.com"), passTimeout: "3h" },
    ]);
    const first = await tick(w);
    const own = launches(first)[0]?.record ?? "";
    expect(launches(first)[0]?.outcome).toBe("launched");
    expect(readRecord(own, dispatchState(w))?.passTimeoutSec).toBe(10_800);
    await waitFor("the drive", () => driveRuns(w).length === 1);
    expect(driveRuns(w)[0]?.argv).toEqual([
      "7",
      "--bots-only",
      "--pass-timeout",
      "10800",
      "--",
      ...PASS.slice(4),
    ]);
    await waitFor("the exit", () => exitWritten(w, own));
  });

  it("records the account's pass_timeout on a takeover as well", async () => {
    const { w } = fixture();
    const ledger = stoppedLedger(7, undefined);
    w.setComments(7, [
      ledgerComment(701, {
        ...ledger,
        driver: {
          ...ledger.driver,
          state: "running",
          started: "2026-10-30T21:30:00.000Z",
          heartbeat: "2026-10-30T22:00:00.000Z",
        },
      }),
    ]);
    machineFile(w, [
      { ...account(w, "a", "a@example.com"), max: 1, passTimeout: "7200s" },
    ]);
    const wedged = Bun.spawn(["sleep", "120"]);
    cleanups.push(() => wedged.kill());
    const row = (await processTable())?.find((r) => r.pid === wedged.pid);
    earlierRecord(w, { id: "20261030T210000Z-bbbbbbbb", account: "a" });
    claimed(w, "20261030T210000Z-bbbbbbbb", {
      hostId: "",
      host: hostname(),
      bootId: bootId(),
      pid: wedged.pid,
      start: row?.start ?? "",
      claimedAt: "2026-10-30T21:00:00.000Z",
    });
    const receipt = await tick(w);
    const [launched] = launches(receipt);
    expect(launched).toMatchObject({ action: "takeover", outcome: "launched" });
    expect(
      readRecord(launched?.record ?? "", dispatchState(w))?.passTimeoutSec,
    ).toBe(7200);
    await waitFor("the drive", () => driveRuns(w).length === 1);
    expect(driveRuns(w)[0]?.argv).toEqual([
      "7",
      "--take-over",
      "--bots-only",
      "--pass-timeout",
      "7200",
      "--",
      ...PASS.slice(4),
    ]);
    await waitFor("the exit", () => exitWritten(w, launched?.record ?? ""));
  });

  it("launches no second pass on the ledger facts drive.ts refused with exit 11, and says why", async () => {
    const { w } = fixture();
    machineFile(w, [account(w, "a", "a@example.com")]);
    writeFileSync(join(w.dir, "drive-exit"), "11");
    const first = await tick(w);
    const record = launches(first)[0]?.record ?? "";
    expect(launches(first)[0]?.outcome).toBe("launched");
    await waitFor("the exit", () => exitWritten(w, record));

    const second = await tick(w);
    expect(launches(second)).toEqual([]);
    expect(second.repos[0]?.quiet).toContainEqual({
      target: "PR #7",
      class: "refused",
      why: `launch record ${record} ended 11, drive.ts's refusal, on these same ledger facts; it is not launched again until they change`,
    });
    expect(terminalCreates(w)).toHaveLength(1);
  });

  it("launches no second pass alongside a driver still running on the ledger facts it was launched for", async () => {
    const { w } = fixture();
    machineFile(w, [account(w, "a", "a@example.com")]);
    // The drive runs until the test lets it end; the ledger still asks for a re-arm meanwhile.
    const hold = join(w.dir, "drive-hold");
    writeFileSync(hold, "");
    cleanups.push(() => rmSync(hold, { force: true }));
    const first = await tick(w);
    const record = launches(first)[0]?.record ?? "";
    expect(launches(first)[0]?.outcome).toBe("launched");
    await waitFor("the drive", () => driveRuns(w).length === 1);

    const second = await tick(w);
    expect(launches(second)).toEqual([]);
    const held = second.repos[0]?.running.find((r) => r.target === "PR #7");
    const pid = Number(/is running, pid (\d+)/.exec(held?.reason ?? "")?.[1]);
    expect(held?.reason).toContain(`launch record ${record} (rearm on a)`);
    expect(pid).toBeGreaterThan(0);
    // The wrapper the tick names is the live one: the drive it started has not ended.
    expect(() => process.kill(pid, 0)).not.toThrow();
    expect(exitWritten(w, record)).toBe(false);
    expect(terminalCreates(w)).toHaveLength(1);
    expect(driveRuns(w)).toHaveLength(1);

    rmSync(hold);
    await waitFor("the exit", () => exitWritten(w, record));
  });

  it("takes over a silent driver this machine started, in the replaced record's slot", async () => {
    const { w } = fixture();
    const ledger = stoppedLedger(7, undefined);
    w.setComments(7, [
      ledgerComment(701, {
        ...ledger,
        driver: {
          ...ledger.driver,
          state: "running",
          started: "2026-10-30T21:30:00.000Z",
          heartbeat: "2026-10-30T22:00:00.000Z",
        },
      }),
    ]);
    machineFile(w, [{ ...account(w, "a", "a@example.com"), max: 1 }]);
    const wedged = Bun.spawn(["sleep", "120"]);
    cleanups.push(() => wedged.kill());
    const row = (await processTable())?.find((r) => r.pid === wedged.pid);
    earlierRecord(w, { id: "20261030T210000Z-bbbbbbbb", account: "a" });
    claimed(w, "20261030T210000Z-bbbbbbbb", {
      hostId: "",
      host: hostname(),
      bootId: bootId(),
      pid: wedged.pid,
      start: row?.start ?? "",
      claimedAt: "2026-10-30T21:00:00.000Z",
    });

    const receipt = await tick(w);
    const [launched] = launches(receipt);
    expect(launched).toMatchObject({
      action: "takeover",
      outcome: "launched",
      account: "a",
    });
    await waitFor("the drive", () => driveRuns(w).length === 1);
    expect(driveRuns(w)[0]?.argv).toEqual(["7", "--take-over", ...PASS]);
    await waitFor("the exit", () => exitWritten(w, launched?.record ?? ""));
  });

  it("does not take over a driver this machine's record did not start", async () => {
    const { w } = fixture();
    const ledger = stoppedLedger(7, undefined);
    w.setComments(7, [
      ledgerComment(701, {
        ...ledger,
        driver: {
          ...ledger.driver,
          state: "running",
          // Started long after the record's wrapper was claimed and ended.
          started: "2026-10-30T23:30:00.000Z",
          heartbeat: "2026-10-30T23:31:00.000Z",
        },
      }),
    ]);
    machineFile(w, [{ ...account(w, "a", "a@example.com"), max: 1 }]);
    earlierRecord(w, { id: "20261030T210000Z-bbbbbbbb", account: "a" });
    claimed(
      w,
      "20261030T210000Z-bbbbbbbb",
      {
        hostId: "",
        host: hostname(),
        bootId: bootId(),
        pid: 2 ** 22 + 1,
        start: "gone",
        claimedAt: "2026-10-30T21:00:00.000Z",
      },
      0,
    );
    expect(launches(await tick(w))).toEqual([]);
    expect(terminalCreates(w)).toHaveLength(0);
  });

  it("launches nothing while a record is pending", async () => {
    const { w } = fixture();
    machineFile(w, [account(w, "a", "a@example.com")]);
    writeFileSync(join(w.dir, "orca-terminal-noop"), "");
    expect(launches(await tick(w))[0]?.outcome).toBe("launched");
    const second = await tick(w);
    expect(launches(second)).toEqual([]);
    expect(second.repos[0]?.running[0]?.reason).toContain("is pending");
    expect(terminalCreates(w)).toHaveLength(1);
  });

  it("retries a lost launch answer only under its own record and key", async () => {
    const { w } = fixture();
    // The runtime timeout also bounds the identity resolver's spawn; 10s leaves it room under CI load.
    machineFile(w, [account(w, "a", "a@example.com")], {
      runtime_timeout: "10s",
    });
    writeFileSync(join(w.dir, "orca-terminal-hang"), "");
    const first = launches(await tick(w))[0];
    expect(first?.outcome).toBe("lost");
    rmSync(join(w.dir, "orca-terminal-hang"));

    const second = launches(await tick(w));
    expect(second).toHaveLength(1);
    expect(second[0]).toMatchObject({
      outcome: "retried",
      record: first?.record,
    });
    expect(recordIds(w)).toEqual([first?.record ?? ""]);
    // Each attempt carries its own deadline for recording the tab; the rest of
    // the command is the same record and key.
    const commands = terminalCreates(w).map((a) =>
      a[a.indexOf("--command") + 1]?.replace(
        /JIG_ORCA_TAB_PENDING=\d+/,
        "JIG_ORCA_TAB_PENDING=<due>",
      ),
    );
    expect(commands).toHaveLength(2);
    expect(commands[0]).toBe(commands[1]);
    await waitFor("the exit", () => exitWritten(w, first?.record ?? ""));
  });

  it("starts nothing when the account's directory resolves to another identity", async () => {
    const { w } = fixture();
    const b = account(w, "b", "someone-else@example.com");
    machineFile(w, [{ ...b, identity: "b@example.com" }]);
    const [refused] = launches(await tick(w));
    expect(refused?.outcome).toBe("refused");
    expect(refused?.detail).toBe(
      `identity check: ${b.dir} resolves to someone-else@example.com, not b@example.com`,
    );
    expect(terminalCreates(w)).toEqual([]);
    expect(recordIds(w)).toEqual([]);
  });

  it("waits, naming every account's slots, when no account is free", async () => {
    const { w } = fixture();
    machineFile(w, [account(w, "a", "a@example.com")]);
    writeWall(
      { account: "a", resetAt: "2099-01-01T00:00:00.000Z", source: "test" },
      dispatchState(w),
    );
    const [waiting] = launches(await tick(w));
    expect(waiting).toMatchObject({
      outcome: "waits",
      detail:
        "no account has a free slot: a weight 100 (effective 0), 0/2 (walled until 2099-01-01T00:00:00.000Z)",
    });
  });
});
