/** A provider account's original transcripts leave its directory: its own sessions as a launch ends, everything once a tick finds the account idle. */
import { afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { harnessNamed } from "../../shared/agent-harness/index.ts";
import { type LaunchRecord, writeRecord } from "../lib/launches.ts";
import type { MachineAccount } from "../lib/machine-config.ts";
import { providerIdentity } from "../../shared/machine-file/provider-account.ts";
import {
  MANAGED_SKILL_MARKER,
  materializeProviderSkills,
} from "../lib/provider-skills.ts";
import {
  claimAccountDirectory,
  claimSessionRemoval,
  materializeProviderPinFiles,
  OWNED_MARKER,
  removeLaunchTranscripts,
  sweepProviderTranscripts,
  writeProviderPinFiles,
} from "../lib/provider-transcripts.ts";
import { closeStateDb } from "../lib/state.ts";

const SESSION = "0b4f6a2e-6c1d-4e2a-9f3b-5d8c7e6a1b2c";
const OTHER = "9a8b7c6d-1e2f-4a3b-8c9d-0e1f2a3b4c5d";
const IDENTITY = providerIdentity(
  "openrouter",
  "op://Jig/router/credential",
  "https://openrouter.ai/api",
);
const PROVIDER = {
  provider: "openrouter",
  harness: "claude-code" as const,
  baseUrl: "https://openrouter.ai/api",
  identity: IDENTITY,
};

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    closeStateDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});
function temp(): string {
  const root = mkdtempSync(join(tmpdir(), "provider-transcripts-"));
  roots.push(root);
  return root;
}

/** Write each of `paths` under `dir`, making its directories. */
function place(dir: string, paths: string[], marked = true): void {
  mkdirSync(dir, { recursive: true });
  if (marked) writeFileSync(join(dir, OWNED_MARKER), "");
  for (const path of paths) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), "the pass printed its key here\n");
  }
}

const OWN = [
  `projects/p/${SESSION}.jsonl`,
  `projects/p/${SESSION}/subagents/agent-1.jsonl`,
  `file-history/${SESSION}/a.ts`,
  `todos/${SESSION}-agent-${SESSION}.json`,
  `debug/${SESSION}.txt`,
];
const OTHERS = [`projects/p/${OTHER}.jsonl`, "history.jsonl"];

function account(configDir: string): MachineAccount {
  return {
    name: "router",
    vendor: "claude",
    configDir,
    identity: IDENTITY,
    maxPerAccount: 2,
    provider: {
      harness: "claude-code",
      provider: "openrouter",
      baseUrl: "https://openrouter.ai/api",
      credential: "op://Jig/router/credential",
      billing: "pay-per-token",
      spendCap: { daily: "20.00", perRun: null, timezone: "UTC" },
      models: null,
    },
  };
}

describe("as a provider account's launch ends", () => {
  it("removes every entry of the harness's session stores that carries one of its sessions, and nothing of another's", () => {
    const configDir = temp();
    place(configDir, [...OWN, ...OTHERS]);
    expect(
      removeLaunchTranscripts(
        { provider: PROVIDER, vendor: "claude", configDir },
        [SESSION],
      ),
    ).toBeGreaterThan(0);
    for (const path of OWN)
      expect(existsSync(join(configDir, path))).toBe(false);
    for (const path of OTHERS)
      expect(existsSync(join(configDir, path))).toBe(true);
  });

  it("leaves a subscription account's directory alone: it is the host's login", () => {
    const configDir = temp();
    place(configDir, OWN);
    expect(
      removeLaunchTranscripts({ vendor: "claude", configDir }, [SESSION]),
    ).toBe(0);
    for (const path of OWN)
      expect(existsSync(join(configDir, path))).toBe(true);
  });
});

describe("a provider account's directory", () => {
  it("is marked as Jig's only when it is absent or empty at the first launch", () => {
    const absent = join(temp(), "absent");
    expect(claimAccountDirectory(absent)).toBe(true);
    expect(existsSync(join(absent, OWNED_MARKER))).toBe(true);
    // A person's own directory already holds their sessions: it is never marked.
    const persons = temp();
    place(persons, OWN, false);
    expect(claimAccountDirectory(persons)).toBe(false);
    expect(existsSync(join(persons, OWNED_MARKER))).toBe(false);
  });

  it("keeps everything when it holds no marker, at a launch's end and at a tick", async () => {
    const root = temp();
    const persons = temp();
    place(persons, [...OWN, ...OTHERS], false);
    expect(
      removeLaunchTranscripts(
        { provider: PROVIDER, vendor: "claude", configDir: persons },
        [SESSION],
      ),
    ).toBe(0);
    expect(await sweepProviderTranscripts([account(persons)], root)).toEqual(
      [],
    );
    for (const path of [...OWN, ...OTHERS])
      expect(existsSync(join(persons, path))).toBe(true);
  });
});

describe("at a tick", () => {
  function pending(id: string, configDir: string): LaunchRecord {
    return {
      version: 1,
      id,
      token: "t",
      action: "rearm",
      repo: "example-org/alpha",
      repoPath: "/repos/alpha",
      pr: 7,
      account: "router",
      vendor: "claude",
      configDir,
      wallBackoffMs: 1000,
      replaces: null,
      facts: "f",
      createdAt: "2026-11-01T00:00:00.000Z",
      workspace: null,
      attempts: [],
      item: null,
      agentId: null,
      model: null,
      effort: null,
      released: false,
      command: null,
      marker: null,
      provider: PROVIDER,
    };
  }

  it("keeps the idle sweep off an account while any launch's removal claim stands, and releases each claim alone", async () => {
    const root = temp();
    const dir = join(temp(), "claimed");
    place(dir, OWN);
    const record = { provider: PROVIDER, configDir: dir };
    const first = claimSessionRemoval(record);
    const second = claimSessionRemoval(record);
    expect(await sweepProviderTranscripts([account(dir)], root)).toEqual([]);
    first();
    expect(await sweepProviderTranscripts([account(dir)], root)).toEqual([]);
    second();
    expect(await sweepProviderTranscripts([account(dir)], root)).toEqual([
      "router",
    ]);
  });

  it("removes what a crashed launch left on an idle provider account, and nothing while a launch holds it", async () => {
    const root = temp();
    const idle = join(temp(), "idle");
    const busy = join(temp(), "busy");
    place(idle, [...OWN, ...OTHERS, ".claude.json"]);
    place(busy, OWN);
    writeRecord(pending("20261101T000000Z-abcdef01", busy), root);
    const { provider: _provider, ...subscription } = account(
      join(temp(), "subscription"),
    );
    const accounts: MachineAccount[] = [
      account(idle),
      { ...account(busy), name: "router-busy" },
      // A subscription account's directory is never swept.
      subscription,
    ];
    place(subscription.configDir, OWN);
    expect(await sweepProviderTranscripts(accounts, root)).toEqual(["router"]);
    for (const path of [...OWN, ...OTHERS])
      expect(existsSync(join(idle, path))).toBe(false);
    // The account's own settings stay: only the session stores go.
    expect(existsSync(join(idle, ".claude.json"))).toBe(true);
    for (const path of OWN) {
      expect(existsSync(join(busy, path))).toBe(true);
      expect(existsSync(join(subscription.configDir, path))).toBe(true);
    }
  });
});

describe("OpenCode's isolated skills", () => {
  const skillDirectory = "config/opencode/skills";

  it("installs current skill definitions in a claimed account and retains them and the policies during a sweep", async () => {
    const root = temp();
    const configDir = join(root, "profile");
    const configured = account(configDir);
    if (configured.provider === undefined)
      throw new Error("expected a provider account");
    const openCode: MachineAccount = {
      ...configured,
      vendor: "opencode",
      provider: {
        ...configured.provider,
        harness: "opencode",
      },
    };
    expect(claimAccountDirectory(configDir)).toBe(true);
    const pins =
      harnessNamed("opencode")?.environment.providerPinFiles("openrouter");
    if (pins == null) throw new Error("expected OpenCode policies");
    expect(materializeProviderPinFiles(configDir, pins)).toBe(true);
    expect(materializeProviderSkills(configDir, skillDirectory).ok).toBe(true);

    const skills = join(configDir, skillDirectory);
    for (const name of [
      "drive-pr",
      "do-item",
      "followup",
      "steward",
      "resolve-review-comments",
      "resolve-conflicts",
    ]) {
      const definition = readFileSync(join(skills, name, "SKILL.md"), "utf8");
      expect(definition).toStartWith(`---\nname: ${name}\n`);
      expect(definition).toContain(
        resolve(import.meta.dir, "../../skills", name),
      );
    }
    const driveSkill = join(skills, "drive-pr/SKILL.md");
    const original = readFileSync(driveSkill, "utf8");
    writeFileSync(driveSkill, `stale${MANAGED_SKILL_MARKER}`);
    expect(materializeProviderSkills(configDir, skillDirectory).ok).toBe(true);
    expect(readFileSync(driveSkill, "utf8")).toBe(original);

    const obsolete = join(skills, "retired/SKILL.md");
    const personal = join(skills, "custom/SKILL.md");
    mkdirSync(dirname(obsolete), { recursive: true });
    mkdirSync(dirname(personal), { recursive: true });
    writeFileSync(obsolete, `---\nname: retired\n---\n${MANAGED_SKILL_MARKER}`);
    writeFileSync(personal, "---\nname: custom\n---\n");
    expect(materializeProviderSkills(configDir, skillDirectory).ok).toBe(true);
    expect(existsSync(obsolete)).toBe(false);
    expect(existsSync(personal)).toBe(true);

    const store = "data/opencode/opencode.db";
    place(configDir, [store]);
    expect(await sweepProviderTranscripts([openCode], root)).toEqual([
      "router",
    ]);
    expect(existsSync(join(configDir, store))).toBe(false);
    expect(readFileSync(driveSkill, "utf8")).toBe(original);
    const pin = "config/opencode/opencode.json";
    const policy = pins[pin];
    if (policy === undefined)
      throw new Error("expected global OpenCode policy");
    expect(readFileSync(join(configDir, pin), "utf8")).toBe(policy);
    expect(existsSync(join(configDir, ".agents/skills"))).toBe(false);
  });

  it("refuses to replace the operator's own definition under a Jig skill's name", () => {
    const configDir = join(temp(), "profile");
    expect(claimAccountDirectory(configDir)).toBe(true);
    const own = join(configDir, skillDirectory, "drive-pr/SKILL.md");
    mkdirSync(dirname(own), { recursive: true });
    writeFileSync(own, "---\nname: drive-pr\n---\nmine\n");
    expect(materializeProviderSkills(configDir, skillDirectory)).toMatchObject({
      ok: false,
      failure: { reason: expect.stringContaining("drive-pr/SKILL.md") },
    });
    expect(readFileSync(own, "utf8")).toBe("---\nname: drive-pr\n---\nmine\n");
  });

  it("refuses an unclaimed profile and a symlink out of a claimed profile", () => {
    const root = temp();
    const configDir = join(root, "profile");
    expect(materializeProviderSkills(configDir, skillDirectory).ok).toBe(false);
    expect(claimAccountDirectory(configDir)).toBe(true);
    const external = join(root, ".agents/skills");
    mkdirSync(external, { recursive: true });
    const isolated = join(configDir, "config/opencode");
    mkdirSync(isolated, { recursive: true });
    symlinkSync(external, join(isolated, "skills"), "junction");
    expect(materializeProviderSkills(configDir, skillDirectory).ok).toBe(false);
    expect(existsSync(join(external, "drive-pr"))).toBe(false);
  });
});

describe("replacing a shared profile file", () => {
  it("applies a planned write only while the file still holds what the writer planned from", () => {
    const configDir = join(temp(), "profile");
    expect(claimAccountDirectory(configDir)).toBe(true);
    const settings = join(configDir, "settings.json");

    // Planned from its absence, still absent: created.
    expect(
      writeProviderPinFiles(configDir, { "settings.json": "first\n" }, false, {
        "settings.json": null,
      }),
    ).toEqual({ ok: true, value: undefined });
    expect(readFileSync(settings, "utf8")).toBe("first\n");

    // Another writer replaced it after planning: its text stands.
    writeFileSync(settings, "operator\n");
    const conflicted = writeProviderPinFiles(
      configDir,
      { "settings.json": "planned\n" },
      false,
      { "settings.json": "first\n" },
    );
    expect(conflicted.ok).toBe(false);
    if (!conflicted.ok) {
      expect(conflicted.failure.code).toBe("pin-write-conflict");
      expect(conflicted.failure.reason).toContain("settings.json");
    }
    expect(readFileSync(settings, "utf8")).toBe("operator\n");

    // Replanned from the text now there: applied.
    expect(
      writeProviderPinFiles(configDir, { "settings.json": "merged\n" }, false, {
        "settings.json": "operator\n",
      }),
    ).toEqual({ ok: true, value: undefined });
    expect(readFileSync(settings, "utf8")).toBe("merged\n");
  });

  it("creates an absent file exclusively, so one another writer creates is never replaced", () => {
    const configDir = join(temp(), "profile");
    expect(claimAccountDirectory(configDir)).toBe(true);
    const settings = join(configDir, "settings.json");

    // The plan read no file; another writer creates one before the write lands.
    writeFileSync(settings, "operator\n");
    const created = writeProviderPinFiles(
      configDir,
      { "settings.json": "planned\n" },
      false,
      { "settings.json": null },
    );
    expect(created.ok).toBe(false);
    if (!created.ok) {
      expect(created.failure.code).toBe("pin-write-conflict");
      expect(created.failure.reason).toContain("settings.json");
    }
    expect(readFileSync(settings, "utf8")).toBe("operator\n");
  });

  it("accepts a file another writer created holding exactly the planned text", () => {
    const configDir = join(temp(), "profile");
    expect(claimAccountDirectory(configDir)).toBe(true);
    const settings = join(configDir, "settings.json");
    writeFileSync(settings, "planned\n");
    expect(
      writeProviderPinFiles(
        configDir,
        { "settings.json": "planned\n" },
        false,
        {
          "settings.json": null,
        },
      ),
    ).toEqual({ ok: true, value: undefined });
    expect(readFileSync(settings, "utf8")).toBe("planned\n");
  });
});
