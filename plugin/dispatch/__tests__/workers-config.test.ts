/**
 * Unit tests for strict `workers:` parsing in `dispatch.yaml` and
 * `dispatch.local.yaml` overrides (`workers-config.ts`, `machine-config.ts`,
 * `machine-local.ts`).
 */
import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { duration, localInterval } from "../../shared/machine-file/duration.ts";
import {
  parseMachineConfigText,
  readMachineConfig,
} from "../lib/machine-config.ts";
import { parseOverlap } from "../lib/overlap-config.ts";
import { dispatchSection } from "../lib/section.ts";
import { WORKERS_DEFAULTS } from "../../shared/machine-file/workers-config.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-workers-cfg-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function baseAccountsYaml(dir: string): string {
  return `
credential_command: [/bin/true]
accounts:
  - name: sub-claude
    vendor: claude
    config_dir: ${join(dir, "claude-sub")}
    identity: user@example.com
    max_per_account: 2
  - name: router-claude
    kind: provider
    harness: claude-code
    provider: openrouter
    base_url: https://openrouter.ai/api
    credential: op://Test/router/credential
    billing: pay-per-token
    spend_cap: { daily: "10.00", per_run: "1.00", timezone: UTC }
    models:
      - id: anthropic/claude-sonnet-4
      - id: deepseek/deepseek-chat
    max_per_account: 4
  - name: oc-router
    kind: provider
    harness: opencode
    provider: openrouter
    base_url: https://openrouter.ai/api
    credential: op://Test/oc/credential
    billing: pay-per-token
    spend_cap: { daily: "10.00", timezone: UTC }
    models:
      - id: openrouter/model-a
    max_per_account: 3
`;
}

describe("workers: section in dispatch.yaml", () => {
  test("parses defaults and role bindings (single account and accounts list)", () => {
    const dir = makeTempDir();
    const yaml = `${baseAccountsYaml(dir)}
workers:
  roles:
    scout:
      account: router-claude
      model: deepseek/deepseek-chat
      effort: low
      timeout: 180s
      max_concurrency: 3
    review:
      accounts: [router-claude, sub-claude]
    implement:
      account: sub-claude
`;
    const parsed = parseMachineConfigText(yaml, "dispatch.yaml");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.workers).toEqual({
      maxConcurrency: WORKERS_DEFAULTS.maxConcurrency,
      defaultTimeoutMs: WORKERS_DEFAULTS.defaultTimeoutMs,
      ttlMs: WORKERS_DEFAULTS.ttlMs,
      roles: {
        scout: {
          accounts: ["router-claude"],
          model: "deepseek/deepseek-chat",
          effort: "low",
          timeoutMs: 180_000,
          maxConcurrency: 3,
        },
        review: {
          accounts: ["router-claude", "sub-claude"],
        },
        implement: {
          accounts: ["sub-claude"],
        },
      },
    });
  });

  test("parses custom host-level max_concurrency, default_timeout, and ttl", () => {
    const dir = makeTempDir();
    const yaml = `${baseAccountsYaml(dir)}
workers:
  max_concurrency: 6
  default_timeout: 3m
  ttl: 12h
  roles:
    scout:
      account: sub-claude
`;
    const parsed = parseMachineConfigText(yaml, "dispatch.yaml");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.workers?.maxConcurrency).toBe(6);
    expect(parsed.value.workers?.defaultTimeoutMs).toBe(180_000);
    expect(parsed.value.workers?.ttlMs).toBe(12 * 3_600_000);
  });

  test("rejects unknown keys under workers and workers.roles.<role>", () => {
    const dir = makeTempDir();
    const badTop = parseMachineConfigText(
      `${baseAccountsYaml(dir)}
workers:
  bogus: 1
`,
      "dispatch.yaml",
    );
    expect(badTop.ok).toBe(false);
    if (!badTop.ok) expect(badTop.failure.reason).toContain("unknown key");

    const badRole = parseMachineConfigText(
      `${baseAccountsYaml(dir)}
workers:
  roles:
    scout:
      account: sub-claude
      persona: detective
`,
      "dispatch.yaml",
    );
    expect(badRole.ok).toBe(false);
    if (!badRole.ok) expect(badRole.failure.reason).toContain("unknown key");
  });

  test("rejects missing, mutually-exclusive, duplicate, or unknown account references", () => {
    const dir = makeTempDir();
    const both = parseMachineConfigText(
      `${baseAccountsYaml(dir)}
workers:
  roles:
    scout:
      account: sub-claude
      accounts: [router-claude]
`,
      "dispatch.yaml",
    );
    expect(both.ok).toBe(false);
    if (!both.ok)
      expect(both.failure.reason).toContain("both account and accounts");

    const neither = parseMachineConfigText(
      `${baseAccountsYaml(dir)}
workers:
  roles:
    scout:
      effort: low
`,
      "dispatch.yaml",
    );
    expect(neither.ok).toBe(false);

    const missing = parseMachineConfigText(
      `${baseAccountsYaml(dir)}
workers:
  roles:
    scout:
      account: nonexistent
`,
      "dispatch.yaml",
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok)
      expect(missing.failure.reason).toContain("not listed in accounts");

    const dup = parseMachineConfigText(
      `${baseAccountsYaml(dir)}
workers:
  roles:
    scout:
      accounts: [sub-claude, sub-claude]
`,
      "dispatch.yaml",
    );
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.failure.reason).toContain("listed twice");
  });

  test("enforces provider models allowlist and OpenCode provider prefix", () => {
    const dir = makeTempDir();
    const disallowedModel = parseMachineConfigText(
      `${baseAccountsYaml(dir)}
workers:
  roles:
    scout:
      account: router-claude
      model: unlisted/model-x
`,
      "dispatch.yaml",
    );
    expect(disallowedModel.ok).toBe(false);
    if (!disallowedModel.ok)
      expect(disallowedModel.failure.reason).toContain("models list");

    const wrongOcPrefix = parseMachineConfigText(
      `${baseAccountsYaml(dir)}
workers:
  roles:
    scout:
      account: oc-router
      model: anthropic/model-a
`,
      "dispatch.yaml",
    );
    expect(wrongOcPrefix.ok).toBe(false);
    if (!wrongOcPrefix.ok)
      expect(wrongOcPrefix.failure.reason).toContain("provider prefix");

    const goodOc = parseMachineConfigText(
      `${baseAccountsYaml(dir)}
workers:
  roles:
    scout:
      account: oc-router
      model: openrouter/model-a
`,
      "dispatch.yaml",
    );
    expect(goodOc.ok).toBe(true);
  });

  test("rejects non-positive durations, concurrency, and unsafe role/effort tokens", () => {
    const dir = makeTempDir();
    const badTimeout = parseMachineConfigText(
      `${baseAccountsYaml(dir)}
workers:
  default_timeout: 0s
`,
      "dispatch.yaml",
    );
    expect(badTimeout.ok).toBe(false);

    const badEffort = parseMachineConfigText(
      `${baseAccountsYaml(dir)}
workers:
  roles:
    scout:
      account: sub-claude
      effort: 'low"; rm -rf /'
`,
      "dispatch.yaml",
    );
    expect(badEffort.ok).toBe(false);

    const badRoleName = parseMachineConfigText(
      `${baseAccountsYaml(dir)}
workers:
  roles:
    ../escape:
      account: sub-claude
`,
      "dispatch.yaml",
    );
    expect(badRoleName.ok).toBe(false);
  });

  test("rejects ambiguous model families, malformed profiles and unknown fields", () => {
    const dir = makeTempDir();
    const profile = `profile: ${dir}/second.md`;
    for (const [entry, reason] of [
      [`models: [other], unknown: true, ${profile}`, "unknown key"],
      [`models: [shared], ${profile}`, "model listed twice: shared"],
      [`models: [], ${profile}`, "must list at least one model"],
      [`models: [bad model], ${profile}`, "must list valid model identifiers"],
      ["models: [other], profile: relative.md", "must be an absolute path"],
      ["models: [other], profile: null", "must be a nonempty string"],
      ["models: [other]", "must be a nonempty string"],
    ] as const) {
      const parsed = parseMachineConfigText(
        `${baseAccountsYaml(dir)}
workers:
  model_families:
    first: { models: [shared], profile: ${dir}/first.md }
    second: { ${entry} }
`,
        "dispatch.yaml",
      );
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.failure.reason).toContain(
          "workers.model_families.second",
        );
        expect(parsed.failure.reason).toContain(reason);
      }
    }

    // Distinct families list distinct identifiers and each keep their profile.
    const valid = parseMachineConfigText(
      `${baseAccountsYaml(dir)}
workers:
  model_families:
    first: { models: [shared], profile: ${dir}/first.md }
    second: { models: [other], profile: ${dir}/second.md }
`,
      "dispatch.yaml",
    );
    expect(valid.ok).toBe(true);
    if (valid.ok && valid.value !== null)
      expect(valid.value.workers?.modelProfiles).toEqual({
        shared: join(dir, "first.md"),
        other: join(dir, "second.md"),
      });
  });

  const localTest = process.platform === "win32" ? test.skip : test;

  localTest(
    "applies dispatch.local.yaml overrides for workers and rejects invalid local overrides",
    () => {
      const dir = mkdtempSync(join(homedir(), ".jig-workers-local-test-"));
      tempDirs.push(dir);
      const machineFile = join(dir, "dispatch.yaml");
      const localFile = join(dir, "dispatch.local.yaml");
      writeFileSync(
        machineFile,
        `${baseAccountsYaml(dir)}
workers:
  max_concurrency: 4
  model_families:
    old: { models: [old], profile: ${dir}/old.md }
  roles:
    scout:
      account: router-claude
      timeout: 180s
      profile: ${dir}/machine.md
`,
      );
      writeFileSync(
        localFile,
        `workers:
  max_concurrency: 2
  model_families:
    small: { models: [small-a, small-b], profile: ${dir}/small.md }
  roles:
    scout:
      accounts: [sub-claude, router-claude]
      timeout: 90s
      profile: ${dir}/scout.md
`,
      );
      chmodSync(localFile, 0o600);
      const loaded = readMachineConfig(machineFile);
      expect(loaded.ok).toBe(true);
      if (!loaded.ok || loaded.value === null) return;
      expect(loaded.value.localProblem).toBeUndefined();
      expect(loaded.value.workers?.maxConcurrency).toBe(2);
      expect(loaded.value.workers?.roles.scout?.accounts).toEqual([
        "sub-claude",
        "router-claude",
      ]);
      expect(loaded.value.workers?.roles.scout?.timeoutMs).toBe(90_000);

      expect(loaded.value.workers?.roles.scout?.profile).toBe(
        join(dir, "scout.md"),
      );
      expect(loaded.value.workers?.modelProfiles).toEqual({
        "small-a": join(dir, "small.md"),
        "small-b": join(dir, "small.md"),
      });

      // `profile: null` clears the machine file's profile, as the other
      // optional role fields read `null` as unset.
      writeFileSync(
        localFile,
        `workers:
  roles:
    scout:
      profile: null
`,
      );
      chmodSync(localFile, 0o600);
      const cleared = readMachineConfig(machineFile);
      expect(cleared.ok).toBe(true);
      if (!cleared.ok || cleared.value === null) return;
      expect(cleared.value.localProblem).toBeUndefined();
      expect(cleared.value.workers?.roles.scout?.profile).toBeUndefined();

      // Unknown key in dispatch.local.yaml under workers.roles.<role> is refused cleanly.
      writeFileSync(
        localFile,
        `workers:
  roles:
    scout:
      bogus: true
`,
      );
      chmodSync(localFile, 0o600);
      const rejected = readMachineConfig(machineFile);
      expect(rejected.ok).toBe(true);
      if (!rejected.ok || rejected.value === null) return;
      expect(rejected.value.localProblem).toContain(
        "unknown key workers.roles.scout.bogus",
      );
    },
  );

  test("accepts day-unit durations up to 24d for workers.ttl and dispatch durations while rejecting 25d and localInterval 1d", () => {
    const dir = makeTempDir();
    expect(duration("7d", "workers.ttl")).toEqual({
      ok: true,
      value: 7 * 86_400_000,
    });
    expect(duration("24d", "workers.ttl")).toEqual({
      ok: true,
      value: 24 * 86_400_000,
    });
    const overMax = duration("25d", "workers.ttl");
    expect(overMax.ok).toBe(false);
    if (!overMax.ok) expect(overMax.failure.reason).toContain("at most 24d");
    expect(duration("0d", "workers.ttl").ok).toBe(false);
    expect(localInterval("1d", "local_loop.interval").ok).toBe(false);

    const parsed = parseMachineConfigText(
      `${baseAccountsYaml(dir)}
workers:
  ttl: 7d
  default_timeout: 1d
  roles:
    scout:
      account: router-claude
      timeout: 2d
`,
      join(dir, "dispatch.yaml"),
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.workers?.ttlMs).toBe(7 * 86_400_000);
    expect(parsed.value.workers?.defaultTimeoutMs).toBe(86_400_000);
    expect(parsed.value.workers?.roles.scout?.timeoutMs).toBe(2 * 86_400_000);

    const section = dispatchSection({
      dispatch: {
        notices_linger: "0d",
        renotify_after: "2d",
      },
    });
    expect(section.ok).toBe(true);
    if (section.ok) {
      expect(section.value.noticesLingerMs).toBe(0);
      expect(section.value.renotifyAfterMs).toBe(2 * 86_400_000);
    }

    const overlap = parseOverlap({
      quiet_after: "14d",
      patience: { high: "0d", low: "1d" },
    });
    expect(overlap.ok).toBe(true);
    if (overlap.ok) {
      expect(overlap.value.quietAfterMs).toBe(14 * 86_400_000);
      expect(overlap.value.patienceMs.high).toBe(0);
      expect(overlap.value.patienceMs.low).toBe(86_400_000);
    }
  });
});
