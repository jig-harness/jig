/** What the tests of an account's narrowing lists (`stages`, `tiers`) share. */
import { expect } from "bun:test";
import { slotTable } from "../lib/accounts.ts";
import { admission } from "../lib/actions/admission.ts";
import { currentMs } from "../../shared/time.ts";
import type { ReadRecord } from "../lib/launches.ts";
import {
  type MachineAccount,
  parseMachineConfigText,
} from "../lib/machine-config.ts";
import type { Action } from "../lib/types.ts";

const ROOT = "/nonexistent-state-root";

/** The machine file with one account whose entry ends with `extra`. */
export function parsed(extra: string) {
  return parseMachineConfigText(
    `accounts:\n  - {name: work, vendor: claude, config_dir: /tmp/work, identity: me@example.com${extra}}\n`,
    "dispatch.yaml",
  );
}

/** The machine file refuses `field: value`, naming the file, field, account and why. */
export function expectRefused(
  field: string,
  value: string,
  says: string,
): void {
  const read = parsed(`, ${field}: ${value}`);
  expect(read.ok).toBe(false);
  if (read.ok) return;
  expect(read.failure.code).toBe("invalid");
  expect(read.failure.reason).toContain("dispatch.yaml");
  expect(read.failure.reason).toContain(`accounts[0].${field}`);
  expect(read.failure.reason).toContain("work");
  expect(read.failure.reason).toContain(says);
}

/** A launch record on `on`, in `state`. */
export function record(
  id: string,
  on: string,
  state: ReadRecord["state"] = { kind: "pending" },
  replaces: string | null = null,
): ReadRecord {
  return {
    state,
    record: {
      version: 1,
      id,
      token: "t",
      action: replaces === null ? "rearm" : "takeover",
      repo: "o/r",
      repoPath: "/tmp/r",
      pr: 7,
      account: on,
      vendor: "claude",
      configDir: `/tmp/config-${on}`,
      wallBackoffMs: 1000,
      replaces,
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
    },
    result: null,
  };
}

/** What admission reads of a tick: these accounts, these records, the turn after `last`. */
export function state(
  accounts: MachineAccount[],
  records: ReadRecord[] = [],
  last: string | null = null,
) {
  return {
    table: slotTable(accounts, records, currentMs(), ROOT),
    last,
    records,
    codexOptIn: { on: true } as const,
    passDeadlineSec: 5400,
  };
}

/** The account an action is admitted on, or the wait. */
export function admitted(
  s: ReturnType<typeof state>,
  a: Action,
): string | { waits: string } {
  const answer = admission(s, a, new Set(), 10_800);
  return "admitted" in answer ? answer.admitted.account.name : answer;
}

/** A machine-file account `name`, with `opts` over its kind's fields. */
export const account = (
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
export const mixed = () => [
  account("frontier"),
  account("slow", { escalateRepairs: true }),
];

/** A rearm of PR #7, with `fields` over its defaults. */
export const rearm = (fields: Partial<Action> = {}): Action => ({
  stage: "rearm",
  target: "PR #7",
  record: "forge",
  reason: "wanted",
  evidence: {},
  ...fields,
});
