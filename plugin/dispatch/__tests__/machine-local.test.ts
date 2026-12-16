import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  realpathSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { load } from "../../shared/yaml.ts";
import {
  parseMachineConfigText,
  readMachineConfig,
} from "../lib/machine-config.ts";
import { readMachineLocal, reopenAdmission } from "../lib/machine-local.ts";
import { tryFileLockSync } from "../../shared/file-lock.ts";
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
    `accounts:
  account-a: {max_per_account: 0, stages: [pickup]}
priorities: {enforce: true}
wall_backoff: 2h
load: {enforce: true, load_per_core: 1.5, memory_free: 0.2, lock_waiters: 3, validation: 0.6, disk_free_gb: 12}
`,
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
  expect(account.stages).toEqual(["pickup"]);
  expect(result.value.wallBackoffMs).toBe(7_200_000);
  expect(result.value.load).toMatchObject({
    loadPerCore: 1.5,
    memoryFree: 0.2,
    lockWaiters: 3,
    validation: 0.6,
    diskFreeBytes: 12 * 1024 ** 3,
  });
  expect(result.value.localValues).toMatchObject({
    "accounts.account-a.stages": ["pickup"],
    wall_backoff: "2h",
  });
  expect(result.value.localSources).toEqual({
    "accounts.account-a.max_per_account": local,
    "priorities.enforce": local,
    "load.enforce": local,
    "load.load_per_core": local,
    "accounts.account-a.stages": local,
    wall_backoff: local,
    "load.memory_free": local,
    "load.lock_waiters": local,
    "load.validation": local,
    "load.disk_free_gb": local,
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
  ["accounts: {account-a: {stages: [notify]}}", "stages"],
  ["accounts: {account-a: {stages: [{toString: false}]}}", "stages"],
  ["wall_backoff: invalid", "wall_backoff"],
  ["load: {lock_waiters: 1.5}", "load.lock_waiters"],
  ["load: {forge_floor: 0.5}", "load.forge_floor"],
  ...[
    "vendor",
    "kind",
    "harness",
    "config_dir",
    "identity",
    "provider",
    "base_url",
    "credential",
    "billing",
    "models",
    "spend_cap",
  ].map(
    (field) =>
      [
        `accounts: {account-a: {${field}: true}}`,
        `accounts.account-a.${field}`,
      ] as const,
  ),
  ...[
    "credential_command",
    "credential_timeout",
    "credential_env",
    "provider_hosts",
    "runtime",
    "process",
    "serve",
    "repositories",
  ].map((field) => [`${field}: true`, field] as const),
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
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value?.localProblem).toContain(local);
    expect(result.value?.localProblem).toContain(key);
    expect(result.value?.localSources).toBeUndefined();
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
  expect(result.ok).toBe(true);
  if (result.ok) expect(result.value?.localProblem).toContain("tracked");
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
  expect(refused.ok).toBe(true);
  if (!refused.ok) return;
  expect(refused.value?.localProblem).toContain("unknown");
  expect(refused.value?.load?.enforce).toBe(true);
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

localTest(
  "keeps a zero slot limit across processes when a later edit is invalid",
  () => {
    const { file, local } = fixture("    max_per_account: 2\n");
    writeFileSync(local, "accounts: {account-a: {max_per_account: 0}}\n", {
      mode: 0o600,
    });
    expect(readMachineConfig(file)).toMatchObject({
      ok: true,
      value: { accounts: [{ maxPerAccount: 0 }] },
    });

    writeFileSync(local, "accounts: [", { mode: 0o600 });
    const result = Bun.spawnSync([
      process.execPath,
      "-e",
      `import { readMachineConfig } from "${import.meta.resolve("../lib/machine-config.ts")}";
    console.log(JSON.stringify(readMachineConfig(process.argv[1])));`,
      file,
    ]);
    expectSpawnExit(result, 0);
    expect(JSON.parse(result.stdout.toString())).toMatchObject({
      ok: true,
      value: {
        accounts: [{ maxPerAccount: 0 }],
        localProblem: expect.stringContaining(local),
        localSources: {
          "accounts.account-a.max_per_account":
            expect.stringContaining("last valid"),
        },
        localValues: { "accounts.account-a.max_per_account": 0 },
      },
    });

    rmSync(local);
    expect(readMachineConfig(file)).toMatchObject({
      ok: true,
      value: { accounts: [{ maxPerAccount: 2 }] },
    });
    writeFileSync(local, "accounts: [", { mode: 0o600 });
    expect(readMachineConfig(file)).toMatchObject({
      ok: true,
      value: { accounts: [{ maxPerAccount: 2 }] },
    });
  },
);

function providerFixture() {
  const { file, local } = fixture();
  writeFileSync(
    file,
    `credential_command: [credential-client]
accounts:
  - name: account-a
    kind: provider
    harness: opencode
    provider: openrouter
    base_url: https://openrouter.ai/api
    credential: op://Test/account-a/credential
    billing: flat-rate
    model: openrouter/model-a
    models:
      - id: openrouter/model-a
      - id: openrouter/model-b
`,
  );
  return { file, local };
}

localTest(
  "overrides an OpenCode provider model with an allowed identifier",
  () => {
    const { file, local } = providerFixture();
    writeFileSync(local, "accounts: {account-a: {model: openrouter/model-b}}", {
      mode: 0o600,
    });
    expect(readMachineConfig(file)).toMatchObject({
      ok: true,
      value: {
        accounts: [{ provider: { model: "openrouter/model-b" } }],
        localValues: { "accounts.account-a.model": "openrouter/model-b" },
        localSources: { "accounts.account-a.model": local },
      },
    });
  },
);

localTest(
  "keeps a saved cap and ceiling together when another saved edit on the account turns invalid",
  () => {
    const { file, local } = providerFixture();
    const base = readFileSync(file, "utf8").replace(
      "    model:",
      "    max_per_account: 4\n    model:",
    );
    writeFileSync(file, base);
    writeFileSync(
      local,
      "accounts: {account-a: {stage_caps: {rearm: 6}, max_per_account: 8, model: openrouter/model-b}}",
      { mode: 0o600 },
    );
    expect(readMachineConfig(file)).toMatchObject({
      ok: true,
      value: { accounts: [{ maxPerAccount: 8, stageCaps: { rearm: 6 } }] },
    });
    writeFileSync(file, base.replace("      - id: openrouter/model-b\n", ""));
    writeFileSync(local, "accounts: [", { mode: 0o600 });
    expect(readMachineConfig(file)).toMatchObject({
      ok: true,
      value: {
        accounts: [
          {
            maxPerAccount: 8,
            stageCaps: { rearm: 6 },
            provider: { model: "openrouter/model-a" },
          },
        ],
      },
    });
  },
);

for (const [model, rule] of [
  ["other/model-b", "provider prefix"],
  ["openrouter/missing", "models"],
] as const) {
  localTest(
    `reports when an OpenCode provider default breaks the ${rule} rule`,
    () => {
      const { file, local } = providerFixture();
      writeFileSync(local, `accounts: {account-a: {model: ${model}}}`, {
        mode: 0o600,
      });
      const read = readMachineConfig(file);
      expect(read).toMatchObject({
        ok: true,
        value: { accounts: [{ provider: { model: "openrouter/model-a" } }] },
      });
      if (!read.ok) return;
      expect(read.value?.localProblem).toContain(local);
      expect(read.value?.localProblem).toContain("accounts.account-a.model");
      expect(read.value?.localProblem).toContain(rule);
    },
  );
}

localTest("refuses a spend cap on a flat-rate account", () => {
  const { file, local } = providerFixture();
  writeFileSync(local, "accounts: {account-a: {spend_cap: {daily: 1}}}", {
    mode: 0o600,
  });
  expect(readMachineConfig(file)).toMatchObject({
    ok: true,
    value: {
      accounts: [{ provider: { billing: "flat-rate", spendCap: null } }],
      localProblem: expect.stringContaining("accounts.account-a.spend_cap"),
    },
  });
});

localTest(
  "a model removed from the machine list during fallback cannot release a local hold",
  () => {
    const { file, local } = providerFixture();
    writeFileSync(
      local,
      "accounts: {account-a: {model: openrouter/model-b, max_per_account: 0}}",
      {
        mode: 0o600,
      },
    );
    expect(readMachineConfig(file)).toMatchObject({
      ok: true,
      value: {
        accounts: [
          { maxPerAccount: 0, provider: { model: "openrouter/model-b" } },
        ],
      },
    });

    writeFileSync(local, "accounts: [", { mode: 0o600 });
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace(
        "      - id: openrouter/model-b\n",
        "",
      ),
    );
    expect(readMachineConfig(file)).toMatchObject({
      ok: true,
      value: {
        accounts: [
          { maxPerAccount: 0, provider: { model: "openrouter/model-a" } },
        ],
        localValues: { "accounts.account-a.max_per_account": 0 },
        localSources: {
          "accounts.account-a.max_per_account":
            expect.stringContaining("last valid"),
        },
        localProblem: expect.stringContaining(local),
      },
    });
  },
);

for (const removed of [false, true]) {
  localTest(
    `refuses to publish over a tracked snapshot (removed: ${removed})`,
    () => {
      const { dir, file, local } = fixture("    max_per_account: 2\n");
      const cache = `${local}.last-valid.json`;
      const original = '{"accounts":{"account-a":{"max_per_account":1}}}';
      writeFileSync(cache, original, { mode: 0o600 });
      for (const args of [
        ["init", "-q"],
        ["add", "dispatch.local.yaml.last-valid.json"],
      ]) {
        expectSpawnExit(Bun.spawnSync(["git", "-C", dir, ...args]), 0);
      }
      if (removed) rmSync(cache);

      writeFileSync(local, "accounts: {account-a: {max_per_account: 0}}", {
        mode: 0o600,
      });
      const read = readMachineConfig(file);
      expect(read).toMatchObject({
        ok: true,
        value: { accounts: [{ maxPerAccount: 0 }] },
      });
      if (!read.ok) return;
      expect(read.value?.localProblem).toContain(cache);
      expect(read.value?.localProblem).toContain("tracked");
      expect(read.value?.localProblem).toContain("admission closed");
      writeFileSync(local, "accounts: [", { mode: 0o600 });
      expect(readMachineConfig(file)).toMatchObject({
        ok: true,
        value: { accounts: [{ maxPerAccount: 0 }] },
      });
      if (removed) {
        expect(existsSync(cache)).toBe(false);
      } else {
        expect(readFileSync(cache, "utf8")).toBe(original);
      }
    },
  );
}

localTest(
  "an older reader rereads instead of applying stale settings after validating",
  () => {
    const { file, local } = fixture("    max_per_account: 2\n");
    const text = readFileSync(file, "utf8");
    const base = parseMachineConfigText(text, file);
    if (!base.ok) throw new Error(base.failure.reason);

    writeFileSync(local, "accounts: {account-a: {max_per_account: 1}}", {
      mode: 0o600,
    });
    const older = readMachineLocal(load(text), base.value, file, (values) => {
      // Interleave a second reader after the first has read the older file,
      // before it can finish validating and publish its snapshot.
      writeFileSync(local, "accounts: {account-a: {max_per_account: 0}}");
      expect(readMachineConfig(file)).toMatchObject({
        ok: true,
        value: { accounts: [{ maxPerAccount: 0 }] },
      });
      const parsed = parseMachineConfigText(JSON.stringify(values), file);
      if (!parsed.ok) throw new Error(parsed.failure.reason);
      return parsed;
    });
    expect(older.accounts[0]?.maxPerAccount).toBe(0);

    writeFileSync(local, "accounts: [");
    expect(readMachineConfig(file)).toMatchObject({
      ok: true,
      value: { accounts: [{ maxPerAccount: 0 }] },
    });
  },
);

localTest("closes admission when publishing local settings fails", () => {
  const { file, local } = fixture("    max_per_account: 2\n");
  const cache = `${local}.last-valid.json`;
  const marker = `${cache}.admission-closed`;
  mkdirSync(cache);
  writeFileSync(local, "accounts: {account-a: {max_per_account: 0}}", {
    mode: 0o600,
  });

  const read = readMachineConfig(file);
  expect(read).toMatchObject({
    ok: true,
    value: { accounts: [{ maxPerAccount: 0 }] },
  });
  if (!read.ok) return;
  expect(read.value?.accounts[0]?.maxPerAccountSource).toContain(
    "admission closed",
  );
  expect(read.value?.localProblem).toContain("admission closed");
  expect(existsSync(marker)).toBe(true);

  writeFileSync(local, "accounts: [", { mode: 0o600 });
  expect(readMachineConfig(file)).toMatchObject({
    ok: true,
    value: { accounts: [{ maxPerAccount: 0 }] },
  });
});

localTest("never follows or truncates an entry at the marker's name", () => {
  const { dir, file, local } = fixture("    max_per_account: 2\n");
  const cache = `${local}.last-valid.json`;
  const marker = `${cache}.admission-closed`;
  const target = join(dir, "elsewhere.txt");
  writeFileSync(target, "keep", { mode: 0o600 });
  symlinkSync(target, marker);
  mkdirSync(cache);
  writeFileSync(local, "accounts: {account-a: {max_per_account: 0}}", {
    mode: 0o600,
  });

  const read = readMachineConfig(file);
  expect(read).toMatchObject({
    ok: true,
    value: { accounts: [{ maxPerAccount: 0 }] },
  });
  expect(readFileSync(target, "utf8")).toBe("keep");

  // An older positive snapshot must not reopen admission while a dangling
  // link holds the marker's name.
  rmSync(cache, { recursive: true });
  writeFileSync(cache, '{"accounts":{"account-a":{"max_per_account":1}}}', {
    mode: 0o600,
  });
  rmSync(target);
  writeFileSync(local, "accounts: [", { mode: 0o600 });
  const dangling = readMachineConfig(file);
  expect(dangling).toMatchObject({
    ok: true,
    value: { accounts: [{ maxPerAccount: 0 }] },
  });
  if (!dangling.ok) return;
  expect(dangling.value?.localProblem).toContain("admission closed");
});

localTest(
  "a saved read reopens admission, unless the marker is not empty",
  () => {
    const { file, local } = fixture("    max_per_account: 2\n");
    const marker = `${local}.last-valid.json.admission-closed`;
    writeFileSync(marker, "", { mode: 0o600 });
    writeFileSync(local, "accounts: {account-a: {max_per_account: 1}}", {
      mode: 0o600,
    });
    expect(readMachineConfig(file)).toMatchObject({
      ok: true,
      value: { accounts: [{ maxPerAccount: 1 }] },
    });
    expect(existsSync(marker)).toBe(false);
    writeFileSync(local, "accounts: [", { mode: 0o600 });
    expect(readMachineConfig(file)).toMatchObject({
      ok: true,
      value: { accounts: [{ maxPerAccount: 1 }] },
    });

    writeFileSync(marker, "someone's notes", { mode: 0o600 });
    writeFileSync(local, "accounts: {account-a: {max_per_account: 1}}", {
      mode: 0o600,
    });
    const kept = readMachineConfig(file);
    expect(kept).toMatchObject({
      ok: true,
      value: { accounts: [{ maxPerAccount: 0 }] },
    });
    if (!kept.ok) return;
    expect(kept.value?.localProblem).toContain("not an empty regular file");
    expect(readFileSync(marker, "utf8")).toBe("someone's notes");
  },
);

localTest(
  "restores the marker when the live file moved on while it was removed",
  () => {
    const { local } = fixture("    max_per_account: 2\n");
    const cache = `${local}.last-valid.json`;
    const marker = `${cache}.admission-closed`;
    const saved = "accounts: {account-a: {max_per_account: 1}}";
    writeFileSync(local, "accounts: {account-a: {max_per_account: 0}}", {
      mode: 0o600,
    });
    writeFileSync(marker, "", { mode: 0o600 });

    // The publisher saved `saved`; the live file now holds a newer hold
    // another reader could not save, so the marker must survive.
    const problem = reopenAdmission(local, cache, {
      text: saved,
      settings: { accounts: { "account-a": { max_per_account: 1 } } },
    });
    expect(problem).toBe("the live settings changed while they were saved");
    expect(existsSync(marker)).toBe(true);
  },
);

localTest(
  "closes admission while a publisher reconciles a removed marker",
  () => {
    const { local, file } = fixture("    max_per_account: 2\n");
    const cache = `${local}.last-valid.json`;
    writeFileSync(cache, '{"accounts":{"account-a":{"max_per_account":1}}}', {
      mode: 0o600,
    });
    writeFileSync(local, "accounts: [", { mode: 0o600 });
    const root = realpathSync(dirname(cache));
    const key = join(root, basename(cache));

    const read = tryFileLockSync(key, () => readMachineConfig(file), {
      root,
      name: "dispatch-local-settings",
    });

    expect(read?.value).toMatchObject({
      ok: true,
      value: { accounts: [{ maxPerAccount: 0 }] },
    });
  },
);

localTest("closes admission when a saved overlay is invalid", () => {
  const { file, local } = fixture("    max_per_account: 2\n");
  writeFileSync(
    `${local}.last-valid.json`,
    '{"accounts":{"account-a":{"unknown":true}}}',
    {
      mode: 0o600,
    },
  );
  writeFileSync(local, "accounts: [", { mode: 0o600 });

  const read = readMachineConfig(file);
  expect(read).toMatchObject({
    ok: true,
    value: { accounts: [{ maxPerAccount: 0 }] },
  });
  if (!read.ok) return;
  expect(read.value?.accounts[0]?.maxPerAccountSource).toContain(
    "admission closed",
  );
  expect(read.value?.localProblem).toContain("admission closed");
});

localTest(
  "falls back to the saved settings after the live file changes twice",
  () => {
    const { file, local } = fixture("    max_per_account: 2\n");
    const text = readFileSync(file, "utf8");
    const base = parseMachineConfigText(text, file);
    if (!base.ok) throw new Error(base.failure.reason);

    writeFileSync(local, "accounts: {account-a: {max_per_account: 0}}", {
      mode: 0o600,
    });
    expect(readMachineConfig(file)).toMatchObject({
      ok: true,
      value: { accounts: [{ maxPerAccount: 0 }] },
    });
    writeFileSync(local, "accounts: {account-a: {max_per_account: 1}}", {
      mode: 0o600,
    });

    let next = 0;
    const read = readMachineLocal(load(text), base.value, file, (values) => {
      writeFileSync(
        local,
        `accounts: {account-a: {max_per_account: ${next++ === 0 ? 0 : 1}}}`,
      );
      expect(readMachineConfig(file)).toMatchObject({ ok: true });
      const parsed = parseMachineConfigText(JSON.stringify(values), file);
      if (!parsed.ok) throw new Error(parsed.failure.reason);
      return parsed;
    });

    expect(read).toMatchObject({
      accounts: [{ maxPerAccount: 1 }],
      localSources: {
        "accounts.account-a.max_per_account":
          expect.stringContaining("last valid"),
      },
      localProblem: expect.stringContaining("changed while they were saved"),
    });
  },
);

localTest(
  "overrides and clears a claude-code provider account's context_window in dispatch.local.yaml",
  () => {
    const dir = mkdtempSync(join(homedir(), ".jig-overlay-test-"));
    dirs.push(dir);
    const file = join(dir, "dispatch.yaml");
    const local = join(dir, "dispatch.local.yaml");
    writeFileSync(
      file,
      [
        "credential_command: [op, read, --no-newline]",
        "accounts:",
        "  - name: router",
        "    kind: provider",
        "    harness: claude-code",
        "    provider: openrouter",
        "    base_url: https://openrouter.ai/api",
        "    credential: op://Jig/router/credential",
        "    spend_cap: { daily: '20.00' }",
        "    model: gateway/model-a",
        "    context_window: 200000",
        "",
      ].join("\n"),
    );

    writeFileSync(
      local,
      "accounts:\n  router:\n    model: gateway/model-b\n    context_window: 400000\n",
      { mode: 0o600 },
    );
    const overridden = readMachineConfig(file);
    expect(overridden.ok).toBe(true);
    if (overridden.ok) {
      expect(overridden.value?.accounts[0]?.provider?.contextWindow).toBe(
        400000,
      );
      expect(overridden.value?.localSources).toMatchObject({
        "accounts.router.context_window": local,
      });
    }

    writeFileSync(local, "accounts:\n  router:\n    context_window: null\n", {
      mode: 0o600,
    });
    const cleared = readMachineConfig(file);
    expect(cleared.ok).toBe(true);
    if (cleared.ok) {
      expect(
        cleared.value?.accounts[0]?.provider?.contextWindow,
      ).toBeUndefined();
    }
  },
);

localTest("overrides reserve_for_workers in dispatch.local.yaml", () => {
  const { file, local } = fixture();
  writeFileSync(local, "accounts: {account-a: {reserve_for_workers: 1}}\n", {
    mode: 0o600,
  });
  const read = readMachineConfig(file);
  expect(read).toMatchObject({
    ok: true,
    value: { accounts: [{ reserveForWorkers: 1 }] },
  });
  if (!read.ok || !read.value) return;
  expect(
    read.value.localSources?.["accounts.account-a.reserve_for_workers"],
  ).toBe(local);
});

localTest("refuses a local reserve_for_workers above max_per_account", () => {
  const { file, local } = fixture("    max_per_account: 2\n");
  writeFileSync(local, "accounts: {account-a: {reserve_for_workers: 3}}\n", {
    mode: 0o600,
  });
  const read = readMachineConfig(file);
  expect(read.ok).toBe(true);
  if (!read.ok || !read.value) return;
  expect(read.value.localProblem).toContain(local);
  expect(read.value.localProblem).toContain(
    "accounts.account-a.reserve_for_workers",
  );
  expect(read.value.accounts[0]?.reserveForWorkers).toBeUndefined();
});

localTest("refuses a null local reserve_for_workers", () => {
  const { file, local } = fixture("    max_per_account: 2\n");
  writeFileSync(local, "accounts: {account-a: {reserve_for_workers: null}}\n", {
    mode: 0o600,
  });
  const read = readMachineConfig(file);
  expect(read.ok).toBe(true);
  if (!read.ok || !read.value) return;
  expect(read.value.localProblem).toContain(local);
  expect(read.value.localProblem).toContain(
    "accounts.account-a.reserve_for_workers",
  );
  expect(read.value.accounts[0]?.reserveForWorkers).toBeUndefined();
});
