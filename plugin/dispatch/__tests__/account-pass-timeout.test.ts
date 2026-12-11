/** An account's `pass_timeout`: what the machine file and the local file accept, and how admission bounds a pass by it. */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expectRefused, parsed } from "./account-fixtures.ts";
import { notAdmitted } from "../lib/accounts.ts";
import {
  type MachineAccount,
  parseMachineConfigText,
  readMachineConfig,
} from "../lib/machine-config.ts";

const localIt = process.platform === "win32" ? it.skip : it;
const ON = { on: true } as const;

describe("an account's pass_timeout in the machine file", () => {
  it("reads a left-out or null value as the global deadline", () => {
    for (const extra of ["", ", pass_timeout: null"]) {
      const read = parsed(extra);
      expect(read.ok).toBe(true);
      if (!read.ok) return;
      expect(read.value.accounts[0]?.passTimeoutSec).toBeUndefined();
    }
  });

  it.each([
    ["10800s", 10_800],
    ["3h", 10_800],
    ["90m", 5400],
    ["24 h", 86_400],
  ])("keeps %p on a subscription account as %p seconds", (value, seconds) => {
    const read = parsed(`, pass_timeout: "${value}"`);
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.accounts[0]?.passTimeoutSec).toBe(seconds);
  });

  it("keeps a value on a provider account", () => {
    const read = parseMachineConfigText(
      [
        "credential_command: [op, read, --no-newline]",
        "accounts:",
        "  - name: slow",
        "    kind: provider",
        "    harness: claude-code",
        "    provider: openrouter",
        "    base_url: https://openrouter.ai/api",
        "    credential: op://Jig/slow/credential",
        "    billing: flat-rate",
        "    pass_timeout: 6h",
        "",
      ].join("\n"),
      "dispatch.yaml",
    );
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.accounts[0]?.passTimeoutSec).toBe(21_600);
  });

  for (const [value, says] of [
    ["0s", "positive duration"],
    ["-5m", "positive duration"],
    ["0", "positive duration"],
    ["3", "positive duration"],
    ["25d", "positive duration"],
    ["577h", "positive duration"],
    ["1.5h", "positive duration"],
    ["[3h]", "positive duration"],
    ["true", "positive duration"],
    ["10800", "positive duration"],
  ] as const)
    it(`refuses ${value}, naming the file, the account and the field`, () =>
      expectRefused("pass_timeout", value, says));
});

describe("dispatch.local.yaml pass_timeout override", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  /** Read `base` with `local` beside it, the base file's one account named worker. */
  function read(base: string, local: string) {
    const dir = mkdtempSync(join(homedir(), ".jig-pass-timeout-local-"));
    dirs.push(dir);
    const file = join(dir, "dispatch.yaml");
    writeFileSync(
      file,
      `accounts:\n  - {name: worker, vendor: claude, config_dir: /tmp/worker, identity: w@example.com${base}}\n`,
    );
    writeFileSync(join(dir, "dispatch.local.yaml"), local, { mode: 0o600 });
    const result = readMachineConfig(file);
    expect(result.ok).toBe(true);
    if (!result.ok || !result.value) throw new Error("machine file unread");
    return { config: result.value, local: join(dir, "dispatch.local.yaml") };
  }

  localIt(
    "sets a deadline the base file leaves out and records its source",
    () => {
      const { config, local } = read(
        "",
        "accounts:\n  worker: {pass_timeout: 3h}\n",
      );
      expect(config.accounts[0]?.passTimeoutSec).toBe(10_800);
      expect(config.localSources?.["accounts.worker.pass_timeout"]).toBe(local);
    },
  );

  localIt("replaces the base file's deadline", () => {
    const { config } = read(
      ", pass_timeout: 1h",
      "accounts:\n  worker: {pass_timeout: 2h}\n",
    );
    expect(config.accounts[0]?.passTimeoutSec).toBe(7200);
  });

  localIt("clears the base file's deadline with null", () => {
    const { config } = read(
      ", pass_timeout: 1h",
      "accounts:\n  worker: {pass_timeout: null}\n",
    );
    expect(config.accounts[0]?.passTimeoutSec).toBeUndefined();
  });

  localIt("leaves the base file's deadline when it is not named", () => {
    const { config } = read(
      ", pass_timeout: 1h",
      "accounts:\n  worker: {max_per_account: 1}\n",
    );
    expect(config.accounts[0]?.passTimeoutSec).toBe(3600);
  });

  localIt(
    "refuses an invalid value, keeping the base file's and naming the account",
    () => {
      const { config, local } = read(
        ", pass_timeout: 1h",
        "accounts:\n  worker: {pass_timeout: 0s}\n",
      );
      expect(config.localProblem).toContain(local);
      expect(config.localProblem).toContain("worker");
      expect(config.localProblem).toContain("pass_timeout");
      expect(config.accounts[0]?.passTimeoutSec).toBe(3600);
    },
  );
});

describe("admission and an account's pass_timeout", () => {
  const codex = (passTimeoutSec?: number): MachineAccount => ({
    name: "c",
    vendor: "codex",
    configDir: "/tmp/codex",
    identity: "id",
    maxPerAccount: 1,
    ...(passTimeoutSec === undefined ? {} : { passTimeoutSec }),
  });

  it("admits a Codex account with a pass_timeout for a drive's pass while the global deadline is 0", () => {
    expect(notAdmitted([codex(7200)], 0, ON)).toEqual([]);
    expect(notAdmitted([codex(7200)], 0, ON, "rearm")).toEqual([]);
    expect(notAdmitted([codex(7200)], 0, ON, "followup")).toEqual([]);
  });

  it("still refuses a Codex account with none, saying the account sets no pass_timeout", () => {
    for (const stage of [undefined, "rearm", "followup"] as const)
      expect(notAdmitted([codex()], 0, ON, stage)).toEqual([
        {
          account: "c",
          vendor: "codex",
          reason: expect.stringContaining("the account sets no pass_timeout"),
        },
      ]);
  });

  it("keeps a pickup's and a steward's own deadline, whatever the account sets", () => {
    for (const stage of ["pickup", "steward"] as const) {
      expect(notAdmitted([codex(7200)], 0, ON, stage)).toEqual([
        {
          account: "c",
          vendor: "codex",
          reason: expect.stringContaining("the pass deadline"),
        },
      ]);
      expect(notAdmitted([codex()], 10_800, ON, stage)).toEqual([]);
    }
  });

  it("admits a Codex account under a positive global deadline with or without a pass_timeout", () => {
    expect(notAdmitted([codex(), codex(60)], 5400, ON)).toEqual([]);
  });
});
