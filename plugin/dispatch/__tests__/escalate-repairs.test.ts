/**
 * An account's `escalate_repairs`: what the machine file accepts and defaults
 * to, how admission routes repair re-drives (a conflict stop, a spent
 * CI-repair budget) between escalating and non-escalating accounts, and the
 * conflict-skip handoff a drive on an escalating account carries.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  admitted,
  expectRefused,
  parsed,
  record,
  state,
} from "./account-fixtures.ts";
import { escalatesRepairs } from "../lib/account-escalation.ts";
import { slotTable } from "../lib/accounts.ts";
import { admission, waitsForRearmSlot } from "../lib/actions/admission.ts";
import { conflictHandoff } from "../lib/actions/drive-escalation.ts";
import { optionalLaunchFields } from "../lib/launch-record-options.ts";
import {
  type MachineAccount,
  parseMachineConfigText,
  readMachineConfig,
} from "../lib/machine-config.ts";
import { stageCommand } from "../run.ts";
import type { Action, StaleCause } from "../lib/types.ts";

const localIt = process.platform === "win32" ? it.skip : it;

describe("an account's escalate_repairs in the machine file", () => {
  it("is left to the account kind's default: a subscription account does not escalate", () => {
    const read = parsed("");
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const work = read.value.accounts[0] as MachineAccount;
    expect(work.escalateRepairs).toBeUndefined();
    expect(escalatesRepairs(work)).toBe(false);
  });

  it("is left to the account kind's default: a provider account escalates", () => {
    const read = parseMachineConfigText(PROVIDER_FILE(""), "dispatch.yaml");
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const cheap = read.value.accounts[0] as MachineAccount;
    expect(cheap.escalateRepairs).toBeUndefined();
    expect(escalatesRepairs(cheap)).toBe(true);
  });

  it("keeps an explicit value on either kind, over the kind's default", () => {
    const subscription = parsed(", escalate_repairs: true");
    expect(subscription.ok).toBe(true);
    if (subscription.ok)
      expect(escalatesRepairs(subscription.value.accounts[0] ?? {})).toBe(true);
    const provider = parseMachineConfigText(
      PROVIDER_FILE("    escalate_repairs: false\n"),
      "dispatch.yaml",
    );
    expect(provider.ok).toBe(true);
    if (provider.ok) {
      expect(provider.value.accounts[0]?.escalateRepairs).toBe(false);
      expect(escalatesRepairs(provider.value.accounts[0] ?? {})).toBe(false);
    }
  });

  it("reads null as the kind's default", () => {
    const read = parsed(", escalate_repairs: null");
    expect(read.ok).toBe(true);
    if (read.ok)
      expect(read.value.accounts[0]?.escalateRepairs).toBeUndefined();
  });

  for (const value of ['"yes"', "1", "[true]", "{}"])
    it(`refuses ${value}, naming the account`, () =>
      expectRefused("escalate_repairs", value, "must be true or false"));

  it("refuses a non-boolean on a provider account too", () => {
    const read = parseMachineConfigText(
      PROVIDER_FILE('    escalate_repairs: "yes"\n'),
      "dispatch.yaml",
    );
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.failure.reason).toContain("escalate_repairs");
  });
});

const PROVIDER_FILE = (extra: string) =>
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
    extra,
  ].join("\n");

describe("dispatch.local.yaml escalate_repairs override", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  /** The machine file with one account whose entry ends with `extra`, and a local file; the read config. */
  function read(extra: string, local: string) {
    const dir = mkdtempSync(join(homedir(), ".jig-escalate-local-"));
    dirs.push(dir);
    const file = join(dir, "dispatch.yaml");
    writeFileSync(
      file,
      `accounts:\n  - {name: worker, vendor: claude, config_dir: /tmp/worker, identity: w@example.com${extra}}\n`,
    );
    writeFileSync(join(dir, "dispatch.local.yaml"), local, { mode: 0o600 });
    const config = readMachineConfig(file);
    expect(config.ok).toBe(true);
    return config.ok ? config.value : null;
  }

  localIt("applies an override and records its source", () => {
    const config = read(
      "",
      "accounts:\n  worker:\n    escalate_repairs: true\n",
    );
    expect(config?.accounts[0]?.escalateRepairs).toBe(true);
    expect(config?.localValues?.["accounts.worker.escalate_repairs"]).toBe(
      true,
    );
    expect(config?.localProblem).toBeUndefined();
  });

  localIt("clears an override back to the kind's default with null", () => {
    const config = read(
      ", escalate_repairs: true",
      "accounts:\n  worker:\n    escalate_repairs: null\n",
    );
    expect(config?.accounts[0]?.escalateRepairs).toBeUndefined();
    expect(escalatesRepairs(config?.accounts[0] ?? {})).toBe(false);
  });

  localIt("rejects a non-boolean override and keeps the base", () => {
    const config = read(
      ", escalate_repairs: true",
      'accounts:\n  worker:\n    escalate_repairs: "yes"\n',
    );
    expect(config?.accounts[0]?.escalateRepairs).toBe(true);
    expect(config?.localProblem).toContain("escalate_repairs");
  });
});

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

const redrive = (stop: Partial<StaleCause>): Action =>
  rearm({ redrive: { cause: "stopped", change: "c1", ...stop } });

const conflict = redrive({ conflictStop: true });
const ciRepair = redrive({ mechanicalStop: "ci-repair" });

describe("admission of repair re-drives between escalating accounts", () => {
  it("leaves an ordinary rearm to every account that serves rearm", () => {
    expect(admitted(state(mixed(), [], null), rearm())).toBe("frontier");
    expect(admitted(state(mixed(), [], "frontier"), rearm())).toBe("slow");
  });

  it("passes over the escalating account for a conflict re-drive, whatever the turn", () => {
    for (const last of [null, "frontier", "slow"])
      expect(admitted(state(mixed(), [], last), conflict)).toBe("frontier");
  });

  it("passes over the escalating account for a spent CI-repair budget", () => {
    for (const last of [null, "frontier", "slow"])
      expect(admitted(state(mixed(), [], last), ciRepair)).toBe("frontier");
  });

  it("leaves every other stop to every account", () => {
    for (const mechanicalStop of [
      "stall",
      "deadline",
      "ci-infra",
      "check-runs",
      "probe-read",
      "permission-required",
      "forge-limit",
    ] as const)
      expect(
        admitted(state(mixed(), [], "frontier"), redrive({ mechanicalStop })),
      ).toBe("slow");
  });

  it("waits for the non-escalating account when it is full, naming the escalation", () => {
    const full = [record("r1", "frontier")];
    const answer = admitted(state(mixed(), full), conflict);
    expect(answer).toEqual({ waits: expect.any(String) });
    const waits = (answer as { waits: string }).waits;
    expect(waits).toContain(
      "waits for an account that does not escalate repairs",
    );
    expect(waits).toContain("no account has a free slot");
    expect(waits).toContain(
      "slow (escalates repairs to a non-escalating account)",
    );
    // The same fleet runs an ordinary rearm on the free escalating account.
    expect(admitted(state(mixed(), full), rearm())).toBe("slow");
  });

  it("waits for a busy non-escalating account on a spent CI-repair budget too", () => {
    const full = [record("r1", "frontier", { kind: "alive" } as never)];
    expect(admitted(state(mixed(), full), ciRepair)).toEqual({
      waits: expect.stringContaining("escalat"),
    });
  });

  describe("falls back to an escalating account when no non-escalating one is structurally eligible", () => {
    it("on a host whose accounts all escalate", () => {
      const all = [
        account("a", { escalateRepairs: true }),
        account("b", { escalateRepairs: true }),
      ];
      expect(admitted(state(all, [], null), conflict)).toBe("a");
      expect(admitted(state(all, [], "a"), ciRepair)).toBe("b");
    });

    it("when the non-escalating account has max_per_account 0", () => {
      const accounts = [
        account("frontier", { maxPerAccount: 0 }),
        account("slow", { escalateRepairs: true }),
      ];
      expect(admitted(state(accounts), conflict)).toBe("slow");
    });

    it("when the non-escalating account does not serve rearm", () => {
      const accounts = [
        account("frontier", { stages: ["pickup"] }),
        account("slow", { escalateRepairs: true }),
      ];
      expect(admitted(state(accounts), conflict)).toBe("slow");
    });

    it("when the non-escalating account's weight is 0", () => {
      const s = state(mixed());
      (s.table[0] as (typeof s.table)[number]).weight = {
        configured: 0,
        reason: "set to zero",
      };
      expect(admitted(s, conflict)).toBe("slow");
    });

    it("when a preflight or identity failure set the non-escalating account aside", () => {
      const answer = admission(
        state(mixed()),
        conflict,
        new Set(["frontier"]),
        10_800,
      );
      expect("admitted" in answer && answer.admitted.account.name).toBe("slow");
    });

    it("when the repository's allow list admits only the escalating account", () => {
      const accounts = [
        account("frontier"),
        account("slow", { vendor: "codex", escalateRepairs: true }),
      ];
      const answer = admission(
        state(accounts),
        conflict,
        new Set(),
        10_800,
        null,
        { repo: "o/r", providers: ["openai"] },
      );
      expect("admitted" in answer && answer.admitted.account.name).toBe("slow");
    });

    it("when the host's Codex opt-in is off and the non-escalating account is Codex", () => {
      const accounts = [
        account("frontier", { vendor: "codex" }),
        account("slow", { escalateRepairs: true }),
      ];
      const s = state(accounts);
      const answer = admission(
        { ...s, codexOptIn: { on: false, why: "no opt-in" } },
        conflict,
        new Set(),
        10_800,
      );
      expect("admitted" in answer && answer.admitted.account.name).toBe("slow");
    });
  });

  it("keeps a non-escalating account eligible while it is walled or full, so the re-drive waits", () => {
    const s = state(mixed());
    (s.table[0] as (typeof s.table)[number]).wall = {
      until: Date.now() + 3_600_000,
      source: "test",
    } as never;
    const answer = admitted(s, conflict);
    expect(typeof answer).toBe("object");
    expect(answer).toEqual({
      waits: expect.stringContaining("does not escalate repairs"),
    });
  });
});

describe("the wait a bound repair rearm attributes to a slot", () => {
  const bound = (action: Action) => ({
    ...action,
    evidence: { ...action.evidence, rearm: true },
  });

  it("counts the non-escalating account's full slot, not the escalating one's", () => {
    const frontierFull = state(mixed(), [record("r1", "frontier")]);
    expect(waitsForRearmSlot(frontierFull, bound(conflict), new Set())).toBe(
      true,
    );
    const s = state(mixed(), [record("r1", "slow")]);
    (s.table[0] as (typeof s.table)[number]).wall = {
      until: Date.now() + 3_600_000,
      source: "test",
    } as never;
    expect(waitsForRearmSlot(s, bound(conflict), new Set())).toBe(false);
    // An ordinary rearm counts any account's full slot.
    expect(waitsForRearmSlot(s, bound(rearm()), new Set())).toBe(true);
  });

  it("counts the escalating account's full slot once the non-escalating one's wall went unrecorded", () => {
    // That account reopens only when a person clears it, so the re-drive falls back.
    const s = state(mixed(), [record("r1", "slow")]);
    (s.table[0] as (typeof s.table)[number]).wallUnrecorded = true;
    expect(waitsForRearmSlot(s, bound(conflict), new Set())).toBe(true);
  });
});

describe("a takeover of a repair re-drive", () => {
  const takeover = (stop: Action, replaces: string): Action => ({
    ...stop,
    takeover: replaces,
  });

  it("moves off a replaced record's escalating account to a non-escalating one", () => {
    const s = state(mixed(), [
      record("old", "slow", { kind: "died", reason: "gone" } as never),
    ]);
    expect(admitted(s, takeover(conflict, "old"))).toBe("frontier");
  });

  it("stays in the slot of a replaced non-escalating account", () => {
    const s = state(mixed(), [record("old", "frontier")]);
    expect(admitted(s, takeover(conflict, "old"))).toBe("frontier");
  });

  it("stays in an escalating account's slot when no non-escalating account could take it", () => {
    const accounts = [
      account("frontier", { maxPerAccount: 0 }),
      account("slow", { escalateRepairs: true }),
    ];
    const s = state(accounts, [record("old", "slow")]);
    expect(admitted(s, takeover(conflict, "old"))).toBe("slow");
  });

  it("stays in the slot of an escalating account for a takeover that is no repair", () => {
    const s = state(mixed(), [record("old", "slow")]);
    expect(admitted(s, takeover(rearm(), "old"))).toBe("slow");
  });

  it("reads the repair cause from the replaced record when a silent-ledger takeover carries none", () => {
    // A takeover planned from a silent ledger has no cause of its own; the
    // record it replaces kept the conflict re-drive's.
    const silent = record("old", "slow");
    silent.record.redrive = conflict.redrive ?? null;
    const s = state(mixed(), [silent]);
    expect(admitted(s, takeover(rearm(), "old"))).toBe("frontier");
  });

  it("waits for the non-escalating account when it is full", () => {
    const s = state(mixed(), [
      record("old", "slow", { kind: "died", reason: "gone" } as never),
      record("busy", "frontier"),
    ]);
    expect(admitted(s, takeover(ciRepair, "old"))).toEqual({
      waits: expect.stringContaining("does not escalate repairs"),
    });
  });

  it("keeps the replaced slot when the non-escalating account is set aside this tick", () => {
    // Both slots are taken; only the replaced record's own slot can take the
    // takeover, so the scoped seat check must not count the set-aside account.
    const s = state(mixed(), [
      record("old", "slow"),
      record("busy", "frontier"),
    ]);
    const answer = admission(
      s,
      takeover(conflict, "old"),
      new Set(["frontier"]),
      10_800,
    );
    expect("admitted" in answer && answer.admitted.account.name).toBe("slow");
  });

  it("keeps the replaced slot when the allow list admits no non-escalating account", () => {
    const accounts = [
      account("frontier"),
      account("slow", { vendor: "codex", escalateRepairs: true }),
    ];
    const s = state(accounts, [
      record("old", "slow"),
      record("busy", "frontier"),
    ]);
    const answer = admission(
      s,
      takeover(conflict, "old"),
      new Set(),
      10_800,
      null,
      { repo: "o/r", providers: ["openai"] },
    );
    expect("admitted" in answer && answer.admitted.account.name).toBe("slow");
  });
});

describe("the conflict-skip handoff of a drive on an escalating account", () => {
  const tick = (accounts: MachineAccount[]) => state(accounts);
  /** The ledger on, at a head no re-drive spent anything at. */
  const scope = { head: "h1", env: {} };
  const slots = (accounts: MachineAccount[], name: string) => {
    const found = slotTable(accounts, [], 0, "/nonexistent-state-root").find(
      (s) => s.account.name === name,
    );
    if (found === undefined) throw new Error(`no account ${name}`);
    return found;
  };

  it("is recorded when a non-escalating rearm account exists", () => {
    const accounts = mixed();
    expect(
      conflictHandoff(
        tick(accounts),
        "o/r",
        rearm(),
        slots(accounts, "slow"),
        scope,
      ),
    ).toEqual({ escalateConflicts: true });
    expect(
      conflictHandoff(
        tick(accounts),
        "o/r",
        ciRepair,
        slots(accounts, "slow"),
        scope,
      ),
    ).toEqual({ escalateConflicts: true });
  });

  it("is left out for a drive on a non-escalating account", () => {
    const accounts = mixed();
    expect(
      conflictHandoff(
        tick(accounts),
        "o/r",
        rearm(),
        slots(accounts, "frontier"),
        scope,
      ),
    ).toEqual({});
  });

  it("is left out for a conflict re-drive, which fell back to this account", () => {
    const accounts = mixed();
    expect(
      conflictHandoff(
        tick(accounts),
        "o/r",
        conflict,
        slots(accounts, "slow"),
        scope,
      ),
    ).toEqual({});
  });

  it("is left out when no non-escalating account is structurally eligible, so exit 9 cannot loop", () => {
    const accounts = [
      account("frontier", { maxPerAccount: 0 }),
      account("slow", { escalateRepairs: true }),
    ];
    expect(
      conflictHandoff(
        tick(accounts),
        "o/r",
        rearm(),
        slots(accounts, "slow"),
        scope,
      ),
    ).toEqual({});
    const providerOnly = [
      account("a", { escalateRepairs: true }),
      account("b", { escalateRepairs: true }),
    ];
    expect(
      conflictHandoff(
        tick(providerOnly),
        "o/r",
        rearm(),
        slots(providerOnly, "a"),
        scope,
      ),
    ).toEqual({});
  });

  it("is left out when the repository's allow list admits no non-escalating account", () => {
    const accounts = [
      account("frontier"),
      account("slow", { vendor: "codex", escalateRepairs: true }),
    ];
    const s = {
      ...tick(accounts),
      allowedProviders: new Map([["o/r", ["openai"]]]),
    };
    expect(
      conflictHandoff(s, "o/r", rearm(), slots(accounts, "slow"), scope),
    ).toEqual({});
  });
});

describe("a takeover of a live driver no record started", () => {
  /** The host's reading: one live driver for PR #7 in clone `c1`, billing `identity`. */
  const live = (identity: string) => ({
    ok: true as const,
    value: [
      {
        clone: "c1",
        pr: 7,
        pid: 4242,
        host: "test",
        worktree: "/tmp/live-driver-tree",
        log: null,
        since: "2026-01-01T00:00:00.000Z",
        identity,
        vendor: "claude",
      },
    ],
  });
  const holder = {
    takeoverHolder: { verdict: "WEDGED", reason: "no progress", lock: "live" },
  };
  const admittedOn = (
    s: ReturnType<typeof state>,
    action: Action,
    excluded: ReadonlySet<string> = new Set(),
    allowed?: { repo: string; providers: string[] },
  ) => {
    const answer = admission(s, action, excluded, 10_800, "c1", allowed);
    return "admitted" in answer ? answer.admitted.account.name : answer;
  };

  it("moves a repair takeover off the live driver's escalating account", () => {
    const s = { ...state(mixed()), drivers: live("slow@example.com") };
    expect(admittedOn(s, { ...conflict, ...holder })).toBe("frontier");
    expect(admittedOn(s, { ...ciRepair, ...holder })).toBe("frontier");
  });

  it("keeps the live driver's account when the drive is not a repair", () => {
    const s = { ...state(mixed()), drivers: live("slow@example.com") };
    expect(admittedOn(s, { ...rearm(), ...holder })).toBe("slow");
  });

  it("keeps it when every non-escalating account is set aside this tick", () => {
    const s = { ...state(mixed()), drivers: live("slow@example.com") };
    expect(
      admittedOn(s, { ...conflict, ...holder }, new Set(["frontier"])),
    ).toBe("slow");
  });

  it("keeps it when the repository's allow list admits no non-escalating account", () => {
    const accounts = [
      account("frontier"),
      account("slow", { vendor: "codex", escalateRepairs: true }),
    ];
    const s = { ...state(accounts), drivers: live("slow@example.com") };
    expect(
      admittedOn(s, { ...conflict, ...holder }, new Set(), {
        repo: "o/r",
        providers: ["openai"],
      }),
    ).toBe("slow");
  });
});

describe("the launch record's conflict handoff", () => {
  const base = record("r1", "slow").record;

  it("accepts only true, or absence, and refuses any other value", () => {
    expect(optionalLaunchFields({ ...base, escalateConflicts: true })).toBe(
      true,
    );
    expect(optionalLaunchFields({ ...base })).toBe(true);
    // The record's type keeps the field as `true`, so a looser value is refused
    // rather than silently read as one.
    expect(optionalLaunchFields({ ...base, escalateConflicts: false })).toBe(
      false,
    );
    expect(optionalLaunchFields({ ...base, escalateConflicts: "yes" })).toBe(
      false,
    );
  });

  it("reaches the drive as --escalate-conflicts, and only then", () => {
    const argvOf = (extra: object) =>
      stageCommand({ ...base, ...extra, pr: 7, passTimeoutSec: 600 }).argv;
    expect(argvOf({ escalateConflicts: true })).toContain(
      "--escalate-conflicts",
    );
    expect(argvOf({})).not.toContain("--escalate-conflicts");
    const argv = argvOf({ escalateConflicts: true });
    expect(argv.indexOf("--escalate-conflicts")).toBeLessThan(
      argv.indexOf("--"),
    );
  });
});
