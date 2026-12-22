/**
 * Unit tests for the brief profiles a machine file selects
 * (`worker-profiles.ts`): family and role selection without a worker, the
 * host-local provenance of the file, and the bounds that keep the rendered
 * prompt one process argument.
 */
import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readHostLocalFile } from "../../../packages/harness/src/shared/host-local-file.ts";
import {
  type MachineFile,
  parseMachineFileText,
} from "../../../packages/harness/src/shared/machine-file/config.ts";
import {
  briefProfileProblem,
  loadBriefProfiles,
  MAX_PROFILE_BYTES,
  readBriefProfile,
} from "../../../packages/harness/src/shared/machine-file/worker-profiles.ts";

const tempDirs: string[] = [];

/** A directory the host's own file can live in: beneath the home, owner-only. */
function makeHomeDir(): string {
  const dir = mkdtempSync(join(homedir(), ".jig-worker-profile-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function writeProfile(dir: string, name: string, text: string): string {
  const path = join(dir, name);
  writeFileSync(path, text);
  chmodSync(path, 0o600);
  return path;
}

function machineWith(workers: string): MachineFile {
  const parsed = parseMachineFileText(
    `credential_command: [/bin/true]
accounts:
  - name: router
    kind: provider
    harness: claude-code
    provider: openrouter
    base_url: https://openrouter.ai/api
    credential: op://Test/router/credential
    billing: pay-per-token
    spend_cap: { daily: "10.00", per_run: "1.00", timezone: UTC }
    max_per_account: 4
  - name: fallback
    kind: provider
    harness: codex
    provider: openrouter
    base_url: https://openrouter.ai/api
    credential: op://Test/fallback/credential
    billing: pay-per-token
    spend_cap: { daily: "10.00", per_run: "1.00", timezone: UTC }
    max_per_account: 2
workers:
${workers}
`,
    "dispatch.yaml",
  );
  if (!parsed.ok || parsed.value === null)
    throw new Error(
      `machine config is invalid: ${parsed.ok ? "absent" : parsed.failure.reason}`,
    );
  return parsed.value;
}

function loaded(machine: MachineFile, role = "scout") {
  const entry = machine.workers?.roles[role];
  if (entry === undefined) throw new Error(`role ${role} is not configured`);
  return loadBriefProfiles(
    machine,
    entry,
    role,
    machine.workers?.modelProfiles,
  );
}

const localTest = process.platform === "win32" ? test.skip : test;

localTest("reads a profile as the host's own file", () => {
  const dir = makeHomeDir();
  const file = writeProfile(dir, "review.md", "Give each finding a heading.\n");
  const read = readBriefProfile(file);
  expect(read.ok).toBe(true);
  if (read.ok) expect(read.value).toBe("Give each finding a heading.");
});

function gitIn(cwd: string, ...args: string[]): void {
  const run = Bun.spawnSync(["git", "-C", cwd, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (run.exitCode !== 0)
    throw new Error(
      `git ${args.join(" ")} failed: ${run.stderr.toString().trim()}`,
    );
}

localTest(
  "refuses a profile the host does not own or a checkout tracks",
  () => {
    const dir = makeHomeDir();
    const writable = writeProfile(dir, "writable.md", "guidance\n");
    chmodSync(writable, 0o664);
    expect(readBriefProfile(writable).ok).toBe(false);

    const open = join(dir, "open");
    mkdirSync(open, { recursive: true });
    chmodSync(open, 0o700);
    const shared = writeProfile(open, "shared.md", "guidance\n");
    chmodSync(open, 0o770);
    expect(readBriefProfile(shared).ok).toBe(false);

    const repo = join(dir, "dotfiles");
    mkdirSync(repo, { recursive: true });
    gitIn(repo, "init", "-q");
    const tracked = writeProfile(repo, "review.md", "guidance\n");
    gitIn(repo, "add", "review.md");
    expect(readBriefProfile(tracked).ok).toBe(false);

    const safe = join(dir, "safe");
    mkdirSync(safe, { recursive: true });
    chmodSync(safe, 0o700);
    const target = writeProfile(safe, "target.md", "guidance\n");
    const link = join(dir, "link.md");
    symlinkSync(target, link);
    expect(readBriefProfile(link).ok).toBe(true);
  },
);

localTest(
  "refuses a link a checkout tracks or another writer could repoint",
  () => {
    const dir = makeHomeDir();
    const safe = join(dir, "safe");
    mkdirSync(safe, { recursive: true });
    chmodSync(safe, 0o700);
    const secret = writeProfile(safe, "secret.md", "private\n");

    const repo = join(dir, "checkout");
    mkdirSync(repo, { recursive: true });
    chmodSync(repo, 0o700);
    gitIn(repo, "init", "-q");
    const trackedLink = join(repo, "profile.md");
    symlinkSync(secret, trackedLink);
    symlinkSync(safe, join(repo, "briefs"));
    gitIn(repo, "add", "profile.md", "briefs");
    const viaLink = readBriefProfile(trackedLink);
    expect(viaLink.ok).toBe(false);
    if (!viaLink.ok) expect(viaLink.failure.reason).toContain("tracked by Git");
    const viaDirectory = readBriefProfile(join(repo, "briefs", "secret.md"));
    expect(viaDirectory.ok).toBe(false);
    if (!viaDirectory.ok)
      expect(viaDirectory.failure.reason).toContain("tracked by Git");

    const shared = join(dir, "shared");
    mkdirSync(shared, { recursive: true });
    const sharedLink = join(shared, "profile.md");
    symlinkSync(secret, sharedLink);
    chmodSync(shared, 0o770);
    const viaShared = readBriefProfile(sharedLink);
    expect(viaShared.ok).toBe(false);
    if (!viaShared.ok)
      expect(viaShared.failure.reason).toContain("writable by its group");
  },
);

localTest(
  "refuses a link an outer checkout tracks inside a nested repository",
  () => {
    const dir = makeHomeDir();
    const safe = join(dir, "safe");
    mkdirSync(safe, { recursive: true });
    chmodSync(safe, 0o700);
    const secret = writeProfile(safe, "secret.md", "private\n");

    const outer = join(dir, "outer");
    const nested = join(outer, "nested");
    mkdirSync(nested, { recursive: true });
    chmodSync(outer, 0o700);
    chmodSync(nested, 0o700);
    gitIn(outer, "init", "-q");
    const link = join(nested, "profile.md");
    symlinkSync(secret, link);
    gitIn(outer, "add", "nested/profile.md");
    gitIn(nested, "init", "-q");
    const read = readBriefProfile(link);
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.failure.reason).toContain("tracked by Git");
  },
);

localTest(
  "refuses a profile an outer checkout tracks beneath a broken nested repository",
  () => {
    const dir = makeHomeDir();
    const outer = join(dir, "outer");
    const nested = join(outer, "nested");
    mkdirSync(nested, { recursive: true });
    chmodSync(outer, 0o700);
    chmodSync(nested, 0o700);
    gitIn(outer, "init", "-q");
    const profile = writeProfile(nested, "profile.md", "guidance\n");
    gitIn(outer, "add", "nested/profile.md");
    writeFileSync(join(nested, ".git"), "gitdir: /nonexistent\n");
    const read = readBriefProfile(profile);
    expect(read.ok).toBe(false);
    if (!read.ok)
      expect(read.failure.reason).toContain(
        `${join(nested, ".git")} is a Git entry Git cannot open`,
      );
  },
);

localTest(
  "refuses a profile inside a broken repository no outer checkout tracks it in",
  () => {
    const dir = makeHomeDir();
    const broken = join(dir, "broken");
    mkdirSync(broken, { recursive: true });
    chmodSync(broken, 0o700);
    const profile = writeProfile(broken, "profile.md", "guidance\n");
    writeFileSync(join(broken, ".git"), "gitdir: /nonexistent\n");
    const read = readBriefProfile(profile);
    expect(read.ok).toBe(false);
    if (!read.ok)
      expect(read.failure.reason).toContain(
        `${join(broken, ".git")} is a Git entry Git cannot open`,
      );
  },
);

localTest("refuses a missing profile beneath a link a checkout tracks", () => {
  const dir = makeHomeDir();
  const elsewhere = join(dir, "elsewhere");
  mkdirSync(elsewhere, { recursive: true });
  chmodSync(elsewhere, 0o700);
  const repo = join(dir, "checkout");
  mkdirSync(repo, { recursive: true });
  chmodSync(repo, 0o700);
  gitIn(repo, "init", "-q");
  symlinkSync(elsewhere, join(repo, "briefs"));
  gitIn(repo, "add", "briefs");
  const read = readHostLocalFile(join(repo, "briefs", "missing.md"));
  expect(read.ok).toBe(false);
  if (!read.ok) expect(read.failure.reason).toContain("tracked by Git");

  const own = join(dir, "own");
  symlinkSync(elsewhere, own);
  const absent = readHostLocalFile(join(own, "missing.md"));
  expect(absent).toEqual({ ok: true, value: null });

  const onWindows = readHostLocalFile(join(own, "missing.md"), {
    platform: "win32",
  });
  expect(onWindows.ok).toBe(false);
  if (!onWindows.ok)
    expect(onWindows.failure.reason).toContain("cannot be checked on Windows");
  expect(
    readHostLocalFile(join(elsewhere, "missing.md"), { platform: "win32" }),
  ).toEqual({ ok: true, value: null });
});

localTest("refuses an empty, oversized, NUL-bearing or invalid profile", () => {
  const dir = makeHomeDir();
  for (const [name, text] of [
    ["empty.md", "  \n"],
    ["large.md", "x".repeat(MAX_PROFILE_BYTES + 1)],
    ["nul.md", "before\0after\n"],
  ] as const) {
    const read = readBriefProfile(writeProfile(dir, name, text));
    expect(read.ok).toBe(false);
  }
  const invalid = join(dir, "invalid.md");
  writeFileSync(invalid, Buffer.from([0xff, 0xfe, 0x0a]));
  chmodSync(invalid, 0o600);
  expect(readBriefProfile(invalid).ok).toBe(false);
});

localTest("selects a family profile and lets the role profile win", () => {
  const dir = makeHomeDir();
  const family = writeProfile(dir, "family.md", "Family guidance\n");
  const role = writeProfile(dir, "role.md", "Role guidance\n");
  const machine = machineWith(`  model_families:
    small: { models: [small-a, small-b], profile: ${family} }
  roles:
    scout:
      account: router
      model: small-a
    review:
      account: router
      model: small-a
      profile: ${role}
`);
  const scout = loaded(machine);
  expect(scout.ok).toBe(true);
  if (scout.ok) expect(scout.value.get("router")).toBe("Family guidance");
  const review = loaded(machine, "review");
  expect(review.ok).toBe(true);
  if (review.ok) expect(review.value.get("router")).toBe("Role guidance");
});

localTest(
  "reads every candidate account's profile before a brief starts",
  () => {
    const dir = makeHomeDir();
    const family = writeProfile(dir, "fallback.md", "Fallback guidance\n");
    const machine = machineWith(`  model_families:
    fallback: { models: [fallback-a], profile: ${family} }
  roles:
    scout:
      accounts: [fallback, router]
      model: fallback-a
`);
    const profiles = loaded(machine);
    expect(profiles.ok).toBe(true);
    if (profiles.ok) {
      expect(profiles.value.get("fallback")).toBe("Fallback guidance");
      expect(profiles.value.get("router")).toBe("Fallback guidance");
    }
  },
);

localTest(
  "names the role and the path of a profile that cannot be read",
  () => {
    const dir = makeHomeDir();
    const missing = join(dir, "missing.md");
    const machine = machineWith(`  roles:
    scout:
      account: router
      profile: ${missing}
`);
    const problem = briefProfileProblem(machine);
    expect(problem).toContain("scout");
    expect(problem).toContain(missing);
    expect(loaded(machine).ok).toBe(false);
  },
);

test("a role profile names its own path, not the family's", () => {
  const machine = machineWith(`  model_families:
    small: { models: [small-a], profile: /opt/jig/family.md }
  roles:
    scout:
      account: router
      model: small-a
      profile: /opt/jig/role.md
`);
  expect(machine.workers?.roles.scout?.profile).toBe("/opt/jig/role.md");
  expect(machine.workers?.modelProfiles).toEqual({
    "small-a": "/opt/jig/family.md",
  });
});
