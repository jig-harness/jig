/**
 * When the conflict-skip handoff of a drive on an escalating account applies:
 * only while the conflict re-drive it hands the merge to can follow, so a
 * conflict is never stopped for a re-drive that will not come.
 */
import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { record, state } from "./account-fixtures.ts";
import type { Slots } from "../lib/accounts.ts";
import { conflictHandoff } from "../lib/actions/drive-escalation.ts";
import { hasNonEscalatingSeat } from "../lib/repair-routing.ts";
import type { MachineAccount } from "../lib/machine-config.ts";
import type { ReadRecord } from "../lib/launches.ts";
import type { Action, StaleCause } from "../lib/types.ts";

const account = (
  name: string,
  opts: Partial<MachineAccount> = {},
): MachineAccount => ({
  name,
  vendor: "claude",
  configDir: `/tmp/config-${name}`,
  identity: `${name}@example.com`,
  maxPerAccount: 1,
  ...opts,
});

/** A subscription seat (does not escalate) beside a slower account that does. */
const mixed = () => [
  account("frontier"),
  account("slow", { escalateRepairs: true }),
];

const rearm = (fields: Partial<Action> = {}): Action => ({
  stage: "rearm",
  target: "PR #7",
  record: "forge",
  reason: "wanted",
  evidence: {},
  ...fields,
});

const HEAD = "abc123";

/** A launch record of a conflict re-drive of PR #7 at `HEAD`. */
const conflictRedrive = (
  id: string,
  on: string,
  stop: Partial<StaleCause> = {},
  at: ReadRecord["state"] = { kind: "pending" },
): ReadRecord => {
  const r = record(id, on, at);
  r.record.redrive = {
    cause: "stopped on a conflict with its base",
    change: `head ${HEAD}, base def456`,
    conflictStop: true,
    ...stop,
  };
  return r;
};

type Tick = ReturnType<typeof state> & {
  conflictRedrives?: Map<string, number>;
};

const slotsOf = (s: Tick, name: string): Slots => {
  const found = s.table.find((slots) => slots.account.name === name);
  if (found === undefined) throw new Error(`no account ${name}`);
  return found;
};

/** The handoff for a drive of PR #7 at `HEAD` on the escalating account, with the ledger on. */
const handoff = (
  s: Tick,
  action: Action = rearm(),
  scope: Partial<Parameters<typeof conflictHandoff>[4]> = {},
) =>
  conflictHandoff(s, "o/r", action, slotsOf(s, "slow"), {
    head: HEAD,
    env: {},
    ...scope,
  });

describe("the conflict handoff and the repository's conflict re-drive allowance", () => {
  it("applies while a conflict re-drive is allowed and none is spent", () => {
    expect(handoff(state(mixed()))).toEqual({ escalateConflicts: true });
  });

  it("is left out when the repository allows no conflict re-drive", () => {
    const s: Tick = {
      ...state(mixed()),
      conflictRedrives: new Map([["o/r", 0]]),
    };
    expect(handoff(s)).toEqual({});
  });

  it("is left out when this host already spent the allowance at this head", () => {
    expect(
      handoff(state(mixed(), [conflictRedrive("r1", "frontier")])),
    ).toEqual({});
  });

  it("applies while a larger allowance is not yet spent at this head", () => {
    const s: Tick = {
      ...state(mixed(), [conflictRedrive("r1", "frontier")]),
      conflictRedrives: new Map([["o/r", 2]]),
    };
    expect(handoff(s)).toEqual({ escalateConflicts: true });
  });

  it("counts no re-drive made at another head, of another pull request, or stopped by the forge's limit", () => {
    const otherHead = conflictRedrive("r1", "frontier", {
      change: "head 999fff, base def456",
    });
    const otherPr = conflictRedrive("r2", "frontier");
    otherPr.record.pr = 8;
    const limited = conflictRedrive("r3", "frontier", {}, {
      kind: "ended",
      exit: { code: 24 },
    } as never);
    expect(handoff(state(mixed(), [otherHead, otherPr, limited]))).toEqual({
      escalateConflicts: true,
    });
  });
});

describe("the conflict handoff without a ledger", () => {
  /**
   * `conflictHandoff` called with no scope `env`, in a child process whose own
   * environment is `env`: the default the launch relies on when it passes none
   * (`driveRecord` does), which an in-process test may not change.
   */
  function handoffWithoutEnv(env: Record<string, string | undefined>): unknown {
    const script = `
const { slotTable } = await import(${JSON.stringify(resolve(import.meta.dir, "../lib/accounts.ts"))});
const { currentMs } = await import(${JSON.stringify(resolve(import.meta.dir, "../../shared/time.ts"))});
const { conflictHandoff } = await import(${JSON.stringify(resolve(import.meta.dir, "../lib/actions/drive-escalation.ts"))});
const accounts = [
  { name: "frontier", vendor: "claude", configDir: "/tmp/config-frontier", identity: "frontier@example.com", maxPerAccount: 1 },
  { name: "slow", vendor: "claude", configDir: "/tmp/config-slow", identity: "slow@example.com", maxPerAccount: 1, escalateRepairs: true },
];
const table = slotTable(accounts, [], currentMs(), "/nonexistent-state-root");
const slots = table.find((s) => s.account.name === "slow");
const s = { table, last: null, records: [], codexOptIn: { on: true }, passDeadlineSec: 5400 };
const action = { stage: "rearm", target: "PR #7", record: "forge", reason: "wanted", evidence: {} };
console.log(JSON.stringify(conflictHandoff(s, "o/r", action, slots, { head: "abc123" })));
`;
    const proc = Bun.spawnSync([process.execPath, "-e", script], {
      env: { ...process.env, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(proc, 0);
    return JSON.parse(proc.stdout.toString().trim());
  }

  it("is left out when the dispatcher's own environment runs without a ledger", () => {
    expect(handoffWithoutEnv({ DRIVE_PR_LEDGER: "off" })).toEqual({});
  });

  it("applies with the dispatcher's own environment's ledger on", () => {
    expect(handoffWithoutEnv({ DRIVE_PR_LEDGER: "on" })).toEqual({
      escalateConflicts: true,
    });
  });

  it("is left out when the drive runs with DRIVE_PR_LEDGER=off", () => {
    expect(
      handoff(state(mixed()), rearm(), { env: { DRIVE_PR_LEDGER: "off" } }),
    ).toEqual({});
  });

  it("applies with the ledger on", () => {
    expect(
      handoff(state(mixed()), rearm(), { env: { DRIVE_PR_LEDGER: "on" } }),
    ).toEqual({ escalateConflicts: true });
  });
});

describe("the conflict handoff in this launch's admission scope", () => {
  it("is left out when admission set the non-escalating account aside", () => {
    expect(
      handoff(state(mixed()), rearm(), { excluded: new Set(["frontier"]) }),
    ).toEqual({});
  });

  it("is left out for a takeover of a conflict re-drive that carries no cause of its own", () => {
    const replaced = conflictRedrive("old", "slow", {
      change: "head 999fff, base def456",
    });
    expect(
      handoff(state(mixed(), [replaced]), rearm({ takeover: "old" })),
    ).toEqual({});
  });

  it("is left out for a target that names no pull request, whose re-drives cannot be counted", () => {
    expect(handoff(state(mixed()), rearm({ target: "#7" }))).toEqual({});
  });

  it("applies to a takeover whose replaced record was no conflict re-drive", () => {
    expect(
      handoff(
        state(mixed(), [record("old", "slow")]),
        rearm({ takeover: "old" }),
      ),
    ).toEqual({ escalateConflicts: true });
  });
});

describe("a non-escalating account whose wall went unrecorded", () => {
  const unrecorded = () => {
    const s = state(mixed());
    slotsOf(s, "frontier").wallUnrecorded = true;
    return s;
  };

  it("is no seat for a repair re-drive, which falls back to an escalating account", () => {
    const s = unrecorded();
    expect(
      hasNonEscalatingSeat(s.table, {
        kind: "pass",
        deadlineSec: s.passDeadlineSec,
        codex: s.codexOptIn,
      }),
    ).toBe(false);
  });

  it("leaves the drive's conflict phase in place", () => {
    expect(handoff(unrecorded())).toEqual({});
  });
});
