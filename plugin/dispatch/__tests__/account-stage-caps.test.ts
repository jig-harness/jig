/**
 * An account's `stage_caps`: what the machine file and its live overrides
 * accept, how slots are counted per stage, and how admission closes a capped
 * stage while other stages fill the account's remaining slots.
 */
import { afterEach, describe, expect, it, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  account,
  admitted,
  expectRefused,
  parsed,
  record,
  state,
} from "./account-fixtures.ts";
import { holdLock } from "./host-driver-fixtures.ts";
import {
  admitHostDriverTakeover,
  admitRearm,
  admitTakeover,
  replaySlotBlock,
  slotTable,
} from "../lib/accounts.ts";
import { weightReport } from "../lib/account-report.ts";
import { stageCapPart } from "../lib/account-stage-caps.ts";
import { waitsForRearmSlot } from "../lib/actions/admission.ts";
import {
  dropRecord,
  holdRecord,
  type ApplyState,
} from "../lib/actions/launch.ts";
import { orcaRuntime } from "../lib/runtime/orca.ts";
import { readHostDrivers } from "../lib/host-drivers.ts";
import type { ReadRecord } from "../lib/launches.ts";
import {
  type MachineAccount,
  parseMachineConfigText,
  readMachineConfig,
} from "../lib/machine-config.ts";
import { hasNonEscalatingSeat } from "../lib/repair-routing.ts";
import { takesPickup } from "../lib/tick-trackers.ts";
import { shiftRecordHeld } from "../lib/slot-holds.ts";
import type { Action } from "../lib/types.ts";
import { currentMs } from "../../shared/time.ts";

const ROOT = "/nonexistent-state-root";
const CODEX = { on: true } as const;

/** A holding launch record of `action` on `on`. */
function launch(
  id: string,
  on: string,
  action: "rearm" | "pickup" | "followup" | "steward",
  state: ReadRecord["state"] = { kind: "pending" },
): ReadRecord {
  const read = record(id, on, state);
  return { ...read, record: { ...read.record, action } };
}

/** `count` holding launches of `action` on `on`. */
const many = (
  count: number,
  on: string,
  action: "rearm" | "pickup" | "followup" | "steward",
): ReadRecord[] =>
  Array.from({ length: count }, (_, i) => launch(`${action}-${i}`, on, action));

const act = (stage: Action["stage"], fields: Partial<Action> = {}): Action => ({
  stage,
  target: stage === "pickup" ? "#12" : "PR #7",
  record: "forge",
  reason: "wanted",
  evidence: {},
  ...fields,
});

/** The fourteen-slot account the issue measures, its `rearm` capped at eight. */
const wide = (caps: MachineAccount["stageCaps"] = { rearm: 8 }) =>
  account("wide", { maxPerAccount: 14, stageCaps: caps });

describe("an account's stage_caps in the machine file", () => {
  it("reads a left-out or null map as no caps", () => {
    for (const extra of ["", ", stage_caps: null", ", stage_caps: {}"]) {
      const read = parsed(extra);
      expect(read.ok).toBe(true);
      if (read.ok) expect(read.value.accounts[0]?.stageCaps).toBeUndefined();
    }
  });

  it("keeps caps within max_per_account, reading drive as rearm", () => {
    const read = parsed(
      ", max_per_account: 4, stage_caps: {drive: 3, followup: 0, pickup: 4}",
    );
    expect(read.ok).toBe(true);
    if (read.ok)
      expect(read.value.accounts[0]?.stageCaps).toEqual({
        rearm: 3,
        followup: 0,
        pickup: 4,
      });
  });

  it("accepts any cap while max_per_account is 0, which closes the account", () => {
    const read = parsed(", max_per_account: 0, stage_caps: {rearm: 8}");
    expect(read.ok).toBe(true);
  });

  for (const [value, says] of [
    ["{deploy: 1}", "unknown stage deploy"],
    ["{notify: 1}", "unknown stage notify"],
    ["{rearm: -1}", "must be a non-negative whole number"],
    ["{rearm: 1.5}", "must be a non-negative whole number"],
    ["{rearm: one}", "must be a non-negative whole number"],
    ["{rearm: 3}", "above the account's max_per_account of 2"],
    ["{drive: 1, rearm: 1}", "names both drive and rearm"],
    ["[rearm]", "must be a mapping"],
  ] as const)
    it(`refuses ${value}, naming the account and the value`, () =>
      expectRefused("stage_caps", value, says));

  it("accepts stage_caps on a provider account", () => {
    const read = parseMachineConfigText(
      [
        "credential_command: [op, read, --no-newline]",
        "accounts:",
        "  - name: cheap",
        "    kind: provider",
        "    harness: claude-code",
        "    provider: openrouter",
        "    base_url: https://openrouter.ai/api",
        "    credential: op://Jig/cheap/credential",
        "    billing: flat-rate",
        "    max_per_account: 4",
        "    stage_caps: {rearm: 2}",
      ].join("\n"),
      "dispatch.yaml",
    );
    expect(read.ok).toBe(true);
    if (read.ok)
      expect(read.value.accounts[0]?.stageCaps).toEqual({ rearm: 2 });
  });
});

describe("stage_caps in the host's live overrides", () => {
  const localTest = process.platform === "win32" ? test.skip : test;
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });
  function files(base: string, local: string) {
    const dir = mkdtempSync(join(homedir(), ".jig-stage-caps-test-"));
    dirs.push(dir);
    const file = join(dir, "dispatch.yaml");
    writeFileSync(
      file,
      `accounts:\n  - name: account-a\n    vendor: claude\n    config_dir: /home/account-a\n    identity: account-a\n    max_per_account: 4\n${base}`,
    );
    writeFileSync(join(dir, "dispatch.local.yaml"), local, { mode: 0o600 });
    return { file, local: join(dir, "dispatch.local.yaml") };
  }

  localTest("sets caps and records the file they came from", () => {
    const { file, local } = files(
      "",
      "accounts: {account-a: {stage_caps: {drive: 2}}}\n",
    );
    const read = readMachineConfig(file);
    expect(read.ok).toBe(true);
    if (!read.ok || !read.value) return;
    const [work] = read.value.accounts;
    expect(work?.stageCaps).toEqual({ rearm: 2 });
    expect(work?.stageCapsSource).toBe(local);
    expect(read.value.localSources?.["accounts.account-a.stage_caps"]).toBe(
      local,
    );
    expect(read.value.localProblem).toBeUndefined();
  });

  localTest("clears the machine file's caps with null", () => {
    const { file } = files(
      "    stage_caps: {rearm: 1}\n",
      "accounts: {account-a: {stage_caps: null}}\n",
    );
    const read = readMachineConfig(file);
    expect(read.ok).toBe(true);
    if (read.ok) expect(read.value?.accounts[0]?.stageCaps).toBeUndefined();
  });

  localTest(
    "refuses a cap above the account's ceiling, keeping the machine file's settings",
    () => {
      const { file } = files(
        "    stage_caps: {rearm: 1}\n",
        "accounts: {account-a: {stage_caps: {rearm: 5}}}\n",
      );
      const read = readMachineConfig(file);
      expect(read.ok).toBe(true);
      if (!read.ok || !read.value) return;
      expect(read.value.localProblem).toContain(
        "above the account's max_per_account of 4",
      );
      expect(read.value.accounts[0]?.stageCaps).toEqual({ rearm: 1 });
    },
  );
});

describe("a lower local ceiling under the machine file's caps", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });
  const localTest = process.platform === "win32" ? test.skip : test;

  localTest(
    "bounds the caps by the new ceiling and keeps every other override",
    () => {
      const dir = mkdtempSync(join(homedir(), ".jig-stage-caps-ceiling-"));
      dirs.push(dir);
      const file = join(dir, "dispatch.yaml");
      writeFileSync(
        file,
        "accounts:\n  - {name: account-a, vendor: claude, config_dir: /home/account-a, identity: account-a, max_per_account: 14, stage_caps: {rearm: 8, pickup: 2}}\n",
      );
      writeFileSync(
        join(dir, "dispatch.local.yaml"),
        "accounts: {account-a: {max_per_account: 4, stages: [rearm, pickup]}}\n",
        { mode: 0o600 },
      );
      const read = readMachineConfig(file);
      expect(read.ok).toBe(true);
      if (!read.ok || !read.value) return;
      expect(read.value.localProblem).toBeUndefined();
      const [work] = read.value.accounts;
      expect(work?.maxPerAccount).toBe(4);
      expect(work?.stages).toEqual(["rearm", "pickup"]);
      expect(work?.stageCaps).toEqual({ rearm: 4, pickup: 2 });
    },
  );
});

describe("slots held per stage", () => {
  it("counts each holding record under its stage, a takeover sharing its replaced record's slot once", () => {
    const held = [
      ...many(3, "wide", "rearm"),
      launch("p", "wide", "pickup"),
      launch("f", "wide", "followup"),
      launch("gone", "wide", "rearm", {
        kind: "ended",
        exit: { code: 0, signal: null, at: "2026-11-19T09:30:00.000Z" },
        process: null,
      }),
      record("t", "wide", { kind: "pending" }, "rearm-0"),
    ];
    const [slots] = slotTable([wide()], held, currentMs(), ROOT);
    expect(slots?.held).toBe(5);
    expect(slots?.heldByStage).toEqual({ rearm: 3, pickup: 1, followup: 1 });
  });

  it("counts a live driver no record accounts for under rearm", () => {
    const root = mkdtempSync(join(tmpdir(), "stage-caps-drivers-"));
    try {
      const tree = join(root, "tree");
      mkdirSync(tree);
      holdLock(root, 41, tree, "wide@example.com");
      const drivers = readHostDrivers(root);
      if (!drivers.ok) throw new Error(drivers.failure.reason);
      const [slots] = slotTable(
        [wide()],
        [launch("p", "wide", "pickup")],
        currentMs(),
        join(root, "walls"),
        undefined,
        drivers.value,
      );
      expect(slots?.heldByStage).toEqual({ rearm: 1, pickup: 1 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("moves a record's stage count with the in-tick total", () => {
    const [slots] = slotTable([wide()], [], currentMs(), ROOT);
    if (slots === undefined) throw new Error("no slots");
    shiftRecordHeld(slots, { action: "takeover" }, 1);
    shiftRecordHeld(slots, { action: "pickup" }, 1);
    shiftRecordHeld(slots, { action: "pickup" }, -1);
    expect(slots.held).toBe(1);
    expect(slots.heldByStage).toEqual({ rearm: 1, pickup: 0 });
  });
});

describe("admission under a stage cap", () => {
  it("makes rearm wait once eight rearm slots are held on a fourteen-slot account, while follow-ups and pickups take the rest", () => {
    const s = state([wide()], many(8, "wide", "rearm"));
    const answer = admitted(s, act("rearm"));
    expect(answer).toEqual({
      waits: expect.stringContaining(
        "no account has a free slot within its rearm stage cap",
      ),
    });
    expect(answer).toEqual({
      waits: expect.stringContaining("rearm 8/8 stage cap"),
    });
    expect(admitted(s, act("followup"))).toBe("wide");
    expect(admitted(s, act("pickup"))).toBe("wide");
  });

  it("admits rearm below its cap", () => {
    expect(
      admitted(state([wide()], many(7, "wide", "rearm")), act("rearm")),
    ).toBe("wide");
  });

  it("still stops every stage at the account's ceiling", () => {
    const held = [...many(8, "wide", "rearm"), ...many(6, "wide", "followup")];
    expect(admitted(state([wide()], held), act("pickup"))).toEqual({
      waits: expect.stringContaining("no account has a free slot"),
    });
  });

  it("sends a capped stage to another account with room", () => {
    const accounts = [
      wide({ rearm: 1 }),
      account("other", { maxPerAccount: 2 }),
    ];
    expect(
      admitted(state(accounts, many(1, "wide", "rearm")), act("rearm")),
    ).toBe("other");
  });

  it("holds a stage capped at zero out of new launches and pending replays, leaving other stages open", () => {
    const zero = wide({ rearm: 0 });
    const s = state([zero]);
    expect(admitted(s, act("rearm"))).toEqual({
      waits: expect.stringContaining("stage_caps.rearm is 0"),
    });
    expect(admitted(s, act("pickup"))).toBe("wide");
    const slots = s.table[0];
    if (slots === undefined) throw new Error("no slots");
    const pending = launch("r", "wide", "rearm").record;
    expect(replaySlotBlock(slots, pending, CODEX)).toContain(
      "stage_caps.rearm is 0",
    );
    expect(
      replaySlotBlock(slots, launch("p", "wide", "pickup").record, CODEX),
    ).toBeNull();
  });

  it("reports the capped stage as slot capacity a re-arm waits on", () => {
    const s = {
      ...state([wide()], many(8, "wide", "rearm")),
    };
    expect(
      waitsForRearmSlot(
        s,
        act("rearm", { evidence: { rearm: true } }),
        new Set(),
      ),
    ).toBe(true);
    const zero = { ...state([wide({ rearm: 0 })]) };
    expect(
      waitsForRearmSlot(
        zero,
        act("rearm", { evidence: { rearm: true } }),
        new Set(),
      ),
    ).toBe(false);
  });

  it("gives a capped stage zero effective weight in the wait's slot line", () => {
    const table = slotTable(
      [wide()],
      many(8, "wide", "rearm"),
      currentMs(),
      ROOT,
    );
    const answer = admitRearm(table, null, {
      kind: "pass",
      deadlineSec: 5400,
      codex: CODEX,
      stage: "rearm",
    });
    expect("waits" in answer && answer.waits).toContain("effective 0");
  });
});

describe("takeovers under a stage cap", () => {
  it("lets a takeover share the slot of a holding record it replaces while rearm is full", () => {
    const held = many(8, "wide", "rearm");
    const table = slotTable([wide()], held, currentMs(), ROOT);
    const answer = admitTakeover(table, held[0] as ReadRecord, 5400, CODEX);
    expect("admitted" in answer).toBe(true);
  });

  it("makes a takeover that needs a new slot respect the rearm cap", () => {
    const held = many(8, "wide", "rearm");
    const gone = launch("gone", "wide", "rearm", {
      kind: "ended",
      exit: { code: 0, signal: null, at: "2026-11-19T09:30:00.000Z" },
      process: null,
    });
    const table = slotTable([wide()], [...held, gone], currentMs(), ROOT);
    const answer = admitTakeover(table, gone, 5400, CODEX);
    expect("waits" in answer && answer.waits).toContain("rearm 8/8 stage cap");
    const roomy = slotTable(
      [wide()],
      [...held.slice(1), gone],
      currentMs(),
      ROOT,
    );
    expect("admitted" in admitTakeover(roomy, gone, 5400, CODEX)).toBe(true);
  });

  it("holds every takeover out of an account whose rearm cap is zero", () => {
    const held = launch("p", "wide", "rearm");
    const table = slotTable([wide({ rearm: 0 })], [held], currentMs(), ROOT);
    expect(admitTakeover(table, held, 5400, CODEX)).toEqual({
      waits: expect.stringContaining("stage_caps.rearm is 0"),
    });
    expect(
      admitHostDriverTakeover(table, "wide", 5400, CODEX, "rearm"),
    ).toEqual({ waits: expect.stringContaining("stage_caps.rearm is 0") });
  });
});

describe("stage caps in reports", () => {
  it("names each capped stage's occupancy in the snapshot and the weight reason", () => {
    const [slots] = slotTable(
      [wide({ rearm: 8, followup: 4 })],
      [...many(8, "wide", "rearm"), launch("f", "wide", "followup")],
      currentMs(),
      ROOT,
    );
    if (slots === undefined) throw new Error("no slots");
    expect(stageCapPart(slots)).toEqual({
      stageCaps: { rearm: { held: 8, cap: 8 }, followup: { held: 1, cap: 4 } },
    });
    expect(weightReport(slots).reason).toContain(
      "stage caps rearm 8/8, followup 1/4",
    );
    expect(stageCapPart({ account: account("plain") })).toEqual({});
  });
});

describe("a tick's own launches under a stage cap", () => {
  it("closes rearm once the tick holds its cap of rearm launches, and reopens it when one is dropped", () => {
    const root = mkdtempSync(join(tmpdir(), "stage-caps-tick-"));
    try {
      const table = slotTable([wide({ rearm: 2 })], [], currentMs(), ROOT);
      const slots = table[0];
      if (slots === undefined) throw new Error("no slots");
      const apply = {
        root,
        records: [],
        table,
        last: null,
        drivers: { ok: true, value: [] },
        runtime: orcaRuntime(),
      } as unknown as ApplyState;
      const pass = (stage: "rearm" | "pickup") => ({
        kind: "pass" as const,
        deadlineSec: 5400,
        codex: CODEX,
        stage,
      });
      const [first, second] = many(2, "wide", "rearm").map((r) => r.record);
      if (first === undefined || second === undefined)
        throw new Error("no records");
      expect(holdRecord(apply, first, slots)).toBe(true);
      expect(holdRecord(apply, second, slots)).toBe(true);
      expect(slots.heldByStage).toEqual({ rearm: 2 });
      expect("waits" in admitRearm(table, null, pass("rearm"))).toBe(true);
      expect("admitted" in admitRearm(table, null, pass("pickup"))).toBe(true);
      dropRecord(apply, second);
      expect(slots.held).toBe(1);
      expect("admitted" in admitRearm(table, null, pass("rearm"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("other stages' checks under a stage cap", () => {
  it("lets a repair re-drive fall back to an escalating account when the non-escalating one holds rearm at zero", () => {
    const accounts = [
      account("seat", { maxPerAccount: 2, stageCaps: { rearm: 0 } }),
      account("router", { maxPerAccount: 2, escalateRepairs: true }),
    ];
    const s = state(accounts);
    const launch = { kind: "pass" as const, deadlineSec: 5400, codex: CODEX };
    expect(hasNonEscalatingSeat(s.table, launch)).toBe(false);
    const conflict = act("rearm", {
      redrive: { cause: "it conflicts", change: "def", conflictStop: true },
    });
    expect(admitted(s, conflict)).toBe("router");
  });

  it("finds no pickup headroom on an account whose pickup cap is full or zero", () => {
    const [full] = slotTable(
      [wide({ pickup: 1 })],
      many(1, "wide", "pickup"),
      currentMs(),
      ROOT,
    );
    const [zero] = slotTable([wide({ pickup: 0 })], [], currentMs(), ROOT);
    const [open] = slotTable(
      [wide({ pickup: 2 })],
      many(1, "wide", "pickup"),
      currentMs(),
      ROOT,
    );
    expect(full && takesPickup(full)).toBe(false);
    expect(zero && takesPickup(zero)).toBe(false);
    expect(open && takesPickup(open)).toBe(true);
  });

  it("names the local file that set the caps in the wait's slot line", () => {
    const capped = {
      ...wide({ rearm: 1 }),
      stageCapsSource: "/home/me/.jig/dispatch.local.yaml",
    };
    expect(
      admitted(state([capped], many(1, "wide", "rearm")), act("rearm")),
    ).toEqual({
      waits: expect.stringContaining(
        "rearm 1/1 stage cap (stage_caps from /home/me/.jig/dispatch.local.yaml)",
      ),
    });
  });
});
