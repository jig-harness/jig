import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { readMachineConfig } from "../lib/machine-config.ts";
import {
  admitRearm,
  admitHostDriverTakeover,
  type Slots,
} from "../lib/accounts.ts";

const tableFor = (
  account: import("../lib/machine-config.ts").MachineAccount,
): Slots[] => [
  {
    account,
    held: 0,
    weight: { configured: 100, reason: "default" },
    wall: null,
    wallUnrecorded: false,
  },
];
const localTest = process.platform === "win32" ? test.skip : test;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
function fixture(base = "") {
  const dir = mkdtempSync(join(homedir(), ".jig-overlay-test-"));
  dirs.push(dir);
  const file = join(dir, "dispatch.yaml");
  const local = join(dir, "dispatch.local.yaml");
  writeFileSync(
    file,
    `accounts:\n  - name: account-a\n    vendor: claude\n    config_dir: /home/account-a\n    identity: account-a\n${base}`,
  );
  return { dir, file, local };
}

localTest("merges live settings and records their sources", () => {
  const { file, local } = fixture();
  writeFileSync(
    local,
    "accounts:\n  account-a: {max_per_account: 0}\npriorities: {enforce: true}\nload: {enforce: true, load_per_core: 1.5}\n",
    { mode: 0o600 },
  );
  const result = readMachineConfig(file);
  expect(result.ok).toBe(true);
  if (!result.ok || !result.value) return;
  const [account] = result.value.accounts;
  if (!account) throw new Error("fixture has no account");
  expect(account.maxPerAccount).toBe(0);
  expect(result.value.priorities?.enforce).toBe(true);
  expect(result.value.load?.enforce).toBe(true);
  expect(result.value.load?.loadPerCore).toBe(1.5);
  expect(result.value.localSources).toEqual({
    "accounts.account-a.max_per_account": local,
    "priorities.enforce": local,
    "load.enforce": local,
    "load.load_per_core": local,
  });
  const admission = admitRearm(tableFor(account), null, {
    kind: "pass",
    deadlineSec: 60,
    codex: { on: false, why: "test" },
  });
  expect(admission).toHaveProperty("waits");
  if ("waits" in admission) expect(admission.waits).toContain(local);
});

test("accepts a zero base cap", () => {
  const { file } = fixture("    max_per_account: 0\n");
  const result = readMachineConfig(file);
  expect(result.ok && result.value?.accounts[0]?.maxPerAccount).toBe(0);
});

for (const [yaml, key] of [
  ["other: true", "other"],
  ["accounts: {account-a: {stages: []}}", "stages"],
  ["accounts: {account-b: {max_per_account: 1}}", "account-b"],
  ["load: {other: true}", "other"],
  ["priorities: {other: true}", "other"],
  ["load: {load_per_core: -1}", "load.load_per_core"],
  ["priorities: {enforce: nope}", "priorities.enforce"],
  [
    "accounts: {account-a: {max_per_account: -1}}",
    "accounts.account-a.max_per_account",
  ],
] as const) {
  localTest(`refuses ${key}`, () => {
    const { file, local } = fixture();
    writeFileSync(local, yaml, { mode: 0o600 });
    const result = readMachineConfig(file);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.reason).toContain(local);
      expect(result.failure.reason).toContain(key);
    }
  });
}

localTest("refuses a tracked local file", () => {
  const { dir, file, local } = fixture();
  writeFileSync(local, "load: {enforce: true}\n", { mode: 0o600 });
  for (const args of [
    ["init", "-q"],
    ["add", "dispatch.local.yaml"],
  ])
    expectSpawnExit(
      Bun.spawnSync(["git", "-C", dir, ...args], {
        stdout: "pipe",
        stderr: "pipe",
      }),
      0,
    );
  const result = readMachineConfig(file);
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.failure.reason).toContain("tracked");
});

test("zero cap refuses a live driver takeover", () => {
  const { file } = fixture();
  const result = readMachineConfig(file);
  if (!result.ok || !result.value) throw new Error("fixture invalid");
  const [account] = result.value.accounts;
  if (!account) throw new Error("fixture has no account");
  const table = tableFor({ ...account, maxPerAccount: 0 });
  expect(
    admitHostDriverTakeover(
      table,
      "account-a",
      60,
      { on: false, why: "test" },
      "pickup",
    ),
  ).toHaveProperty("waits");
});

localTest("an empty section does not conceal malformed base accounts", () => {
  const { file, local } = fixture();
  writeFileSync(file, "accounts: wrong\n");
  writeFileSync(local, "accounts: {}\n", { mode: 0o600 });
  expect(readMachineConfig(file).ok).toBe(false);
});

localTest("an override does not conceal a malformed base section", () => {
  const { file, local } = fixture("load: wrong\n");
  writeFileSync(local, "load: {enforce: true}\n", { mode: 0o600 });
  expect(readMachineConfig(file).ok).toBe(false);
});

localTest(
  "an override does not conceal an invalid base value it replaces",
  () => {
    const { file, local } = fixture("load:\n  enforce: nope\n");
    writeFileSync(local, "load: {enforce: true}\n", { mode: 0o600 });
    const result = readMachineConfig(file);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.reason).toContain(file);
      expect(result.failure.reason).toContain("load.enforce");
    }
  },
);

localTest(
  "reports an invalid base account before applying its override",
  () => {
    const { file, local } = fixture();
    writeFileSync(
      file,
      `accounts:
  - name: " "
    vendor: claude
    config_dir: /home/account-a
    identity: account-a
`,
    );
    writeFileSync(local, "accounts: {account-a: {max_per_account: 0}}\n", {
      mode: 0o600,
    });
    const result = readMachineConfig(file);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.reason).toContain(file);
      expect(result.failure.reason).toContain("account");
    }
  },
);

localTest("an empty base still applies and validates the overlay", () => {
  const { file, local } = fixture();
  writeFileSync(file, "");
  writeFileSync(local, "load: {enforce: true}\n", { mode: 0o600 });
  const result = readMachineConfig(file);
  expect(result.ok && result.value?.load?.enforce).toBe(true);
  writeFileSync(local, "unknown: true\n");
  const refused = readMachineConfig(file);
  expect(refused.ok).toBe(false);
  if (!refused.ok) expect(refused.failure.reason).toContain("unknown");
});

localTest(
  "matches a canonical account name when the base name has whitespace",
  () => {
    const { file, local } = fixture();
    writeFileSync(
      file,
      `accounts:
  - name: "  account-a  "
    vendor: claude
    config_dir: /home/account-a
    identity: account-a
`,
    );
    writeFileSync(local, "accounts: {account-a: {max_per_account: 0}}\n", {
      mode: 0o600,
    });
    const result = readMachineConfig(file);
    expect(result.ok).toBe(true);
    if (!result.ok || !result.value) return;
    expect(result.value.accounts[0]?.name).toBe("account-a");
    expect(result.value.accounts[0]?.maxPerAccount).toBe(0);
    expect(result.value.localSources).toEqual({
      "accounts.account-a.max_per_account": local,
    });
  },
);
