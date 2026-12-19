/**
 * Claude Code provider-account profiles receive Jig's plugin registration
 * (`jig@jig`) so `/jig:*` slash commands and consumer `claude plugin list --json`
 * discovery work inside an isolated `CLAUDE_CONFIG_DIR` without exposing the
 * host's `~/.claude` directory or overwriting operator-authored files.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { harnessNamed } from "../../shared/agent-harness/index.ts";
import { lockIdentity } from "../../shared/liveness.ts";
import type { MachineAccount } from "../lib/machine-config.ts";
import {
  providerHold,
  providerIdentity,
} from "../../shared/machine-file/provider-account.ts";
import { claudeSettingsBaseUrl } from "../../shared/machine-file/provider-default-route.ts";
import {
  MANAGED_PLUGIN_STATE,
  provisionClaudeProviderPlugin,
} from "../lib/provider-claude-plugin.ts";
import { acquireProfileLock } from "../lib/provider-profile-lock.ts";
import {
  claimAccountDirectory,
  isOwnedAccountDirectory,
  OWNED_MARKER,
  sweepProviderTranscripts,
} from "../lib/provider-transcripts.ts";
import { closeStateDb } from "../lib/state.ts";

const INSTALLED_PLUGIN_ROOT = resolve(import.meta.dir, "../..");
const INSTALLED_VERSION = (
  JSON.parse(
    readFileSync(
      join(INSTALLED_PLUGIN_ROOT, ".claude-plugin", "plugin.json"),
      "utf8",
    ),
  ) as { version: string }
).version;

const IDENTITY = providerIdentity(
  "openrouter",
  "op://Jig/router/credential",
  "https://openrouter.ai/api",
);

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    closeStateDb(root);
    rmSync(root, { recursive: true, force: true });
  }
});

function temp(): string {
  const root = mkdtempSync(join(tmpdir(), "provider-claude-plugin-"));
  roots.push(root);
  return root;
}

function makeFakePlugin(root: string, version: string): string {
  const dir = join(root, `plugin-${version}`);
  mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
  mkdirSync(join(dir, "skills", "drive-pr", "scripts"), { recursive: true });
  writeFileSync(
    join(dir, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: "jig", version }),
  );
  writeFileSync(
    join(dir, "skills", "drive-pr", "SKILL.md"),
    "---\nname: drive-pr\n---\n",
  );
  writeFileSync(
    join(dir, "skills", "drive-pr", "scripts", "push-hold-recheck.ts"),
    "// fixture\n",
  );
  return dir;
}

function claudeProviderAccount(configDir: string): MachineAccount {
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

describe("Claude Code provider profile plugin provisioning", () => {
  it("declares providerPlugin on the Claude Code harness environment", () => {
    expect(harnessNamed("claude")?.environment.providerPlugin).toBe(
      "claude-plugin",
    );
  });

  it("provisions a fresh claimed profile with jig@jig plugin metadata, settings, and skill discovery", () => {
    const root = temp();
    const configDir = join(root, "profile");
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });

    expect(claimAccountDirectory(configDir)).toBe(true);
    expect(provisionClaudeProviderPlugin(configDir)).toEqual({
      ok: true,
      value: undefined,
    });

    const settings = JSON.parse(
      readFileSync(join(configDir, "settings.json"), "utf8"),
    );
    expect(settings).toEqual({ enabledPlugins: { "jig@jig": true } });

    const installed = JSON.parse(
      readFileSync(
        join(configDir, "plugins", "installed_plugins.json"),
        "utf8",
      ),
    );
    expect(installed.version).toBe(2);
    expect(installed.plugins["jig@jig"]).toHaveLength(1);
    expect(installed.plugins["jig@jig"][0]).toMatchObject({
      scope: "user",
      installPath: INSTALLED_PLUGIN_ROOT,
      version: INSTALLED_VERSION,
    });
    expect(
      existsSync(
        join(
          installed.plugins["jig@jig"][0].installPath,
          "skills",
          "drive-pr",
          "scripts",
          "push-hold-recheck.ts",
        ),
      ),
    ).toBe(true);

    const marketplaceDir = resolve(configDir, "plugins", "marketplaces", "jig");
    const known = JSON.parse(
      readFileSync(
        join(configDir, "plugins", "known_marketplaces.json"),
        "utf8",
      ),
    );
    expect(known.jig).toMatchObject({
      source: {
        source: "git",
        url: "https://github.com/jig-harness/jig.git",
        ref: "latest",
      },
      installLocation: marketplaceDir,
      autoUpdate: false,
    });

    const marketplace = JSON.parse(
      readFileSync(
        join(marketplaceDir, ".claude-plugin", "marketplace.json"),
        "utf8",
      ),
    );
    expect(marketplace).toEqual({
      name: "jig",
      owner: { name: "Jig" },
      plugins: [{ name: "jig", source: "./", version: INSTALLED_VERSION }],
    });

    // Compatible with provider route checks (no env.ANTHROPIC_BASE_URL override).
    expect(claudeSettingsBaseUrl(configDir)).toEqual({
      ok: true,
      value: false,
    });
    expect(providerHold(claudeProviderAccount(configDir))).toBeNull();
    expect(
      providerHold({
        configDir,
        provider: {
          harness: "claude-code",
          protocol: "anthropic-messages",
          provider: "openscale",
          baseUrl: "https://api.openscale.so/anthropic",
          allowedHosts: ["api.openscale.so"],
          credential: "op://Jig/openscale/credential",
          billing: "pay-per-token",
          spendCap: { daily: "20.00", perRun: null, timezone: "UTC" },
          models: null,
        },
      }),
    ).toBeNull();

    // Consumer discovery contract: enabled user-scope jig@jig entry resolves skills/.
    const userJig = installed.plugins["jig@jig"].find(
      (entry: { scope: string }) => entry.scope === "user",
    );
    expect(settings.enabledPlugins["jig@jig"]).toBe(true);
    expect(
      existsSync(join(userJig.installPath, "skills", "drive-pr", "SKILL.md")),
    ).toBe(true);
  });

  it("populates an existing claimed profile whose installed_plugins.json Claude Code initialized empty", () => {
    const configDir = join(temp(), "live-profile");
    expect(claimAccountDirectory(configDir)).toBe(true);
    mkdirSync(join(configDir, "plugins"), { recursive: true });
    writeFileSync(join(configDir, ".claude.json"), "{}\n");
    writeFileSync(
      join(configDir, "plugins", "installed_plugins.json"),
      JSON.stringify({ version: 2, plugins: {} }),
    );

    expect(provisionClaudeProviderPlugin(configDir)).toEqual({
      ok: true,
      value: undefined,
    });

    const installed = JSON.parse(
      readFileSync(
        join(configDir, "plugins", "installed_plugins.json"),
        "utf8",
      ),
    );
    expect(installed.plugins["jig@jig"]).toHaveLength(1);
    expect(installed.plugins["jig@jig"][0].installPath).toBe(
      INSTALLED_PLUGIN_ROOT,
    );
    expect(existsSync(join(configDir, ".claude.json"))).toBe(true);
  });

  it("is idempotent across repeated launches and updates cleanly with cache pruning on upgrade", () => {
    const root = temp();
    const configDir = join(root, "profile");
    const v1 = makeFakePlugin(root, "0.400.0");
    const v2 = makeFakePlugin(root, "0.401.0");

    expect(claimAccountDirectory(configDir)).toBe(true);
    expect(
      provisionClaudeProviderPlugin(configDir, { pluginRoot: v1 }),
    ).toEqual({ ok: true, value: undefined });

    const installedPath = join(configDir, "plugins", "installed_plugins.json");
    const knownPath = join(configDir, "plugins", "known_marketplaces.json");
    const statePath = join(configDir, MANAGED_PLUGIN_STATE);
    const firstInstalled = readFileSync(installedPath, "utf8");
    const firstKnown = readFileSync(knownPath, "utf8");
    const firstState = readFileSync(statePath, "utf8");
    const firstEntry = JSON.parse(firstInstalled).plugins["jig@jig"][0];

    // Second run on same version is a no-op with identical contents & timestamps.
    expect(
      provisionClaudeProviderPlugin(configDir, { pluginRoot: v1 }),
    ).toEqual({ ok: true, value: undefined });
    expect(readFileSync(installedPath, "utf8")).toBe(firstInstalled);
    expect(readFileSync(knownPath, "utf8")).toBe(firstKnown);
    expect(readFileSync(statePath, "utf8")).toBe(firstState);

    // Simulate Claude Code caching v1 and another non-Jig plugin/marketplace existing.
    const staleCache = join(
      configDir,
      "plugins",
      "cache",
      "jig",
      "jig",
      "0.400.0",
    );
    const currentCache = join(
      configDir,
      "plugins",
      "cache",
      "jig",
      "jig",
      "0.401.0",
    );
    const otherCache = join(
      configDir,
      "plugins",
      "cache",
      "other",
      "other",
      "1.0.0",
    );
    mkdirSync(staleCache, { recursive: true });
    mkdirSync(currentCache, { recursive: true });
    mkdirSync(otherCache, { recursive: true });
    writeFileSync(join(staleCache, "marker"), "stale");
    writeFileSync(join(currentCache, "marker"), "current");
    writeFileSync(join(otherCache, "marker"), "keep");

    const installedObj = JSON.parse(firstInstalled);
    installedObj.customTopLevel = "keep-me";
    installedObj.plugins["other@other"] = [
      { scope: "user", installPath: "/tmp/other", version: "1.0.0" },
    ];
    writeFileSync(installedPath, JSON.stringify(installedObj, null, 2));

    const knownObj = JSON.parse(firstKnown);
    knownObj.other = {
      source: { source: "directory", path: "/tmp/other" },
      installLocation: "/tmp/other",
    };
    writeFileSync(knownPath, JSON.stringify(knownObj, null, 2));

    // Upgrade to v2 updates Jig entries, preserves installedAt, top-level keys and other plugins, and prunes stale cache.
    expect(
      provisionClaudeProviderPlugin(configDir, { pluginRoot: v2 }),
    ).toEqual({ ok: true, value: undefined });

    const upgraded = JSON.parse(readFileSync(installedPath, "utf8"));
    expect(upgraded.customTopLevel).toBe("keep-me");
    expect(upgraded.plugins["jig@jig"]).toEqual([
      expect.objectContaining({
        scope: "user",
        installPath: v2,
        version: "0.401.0",
        installedAt: firstEntry.installedAt,
      }),
    ]);
    expect(upgraded.plugins["other@other"]).toEqual([
      { scope: "user", installPath: "/tmp/other", version: "1.0.0" },
    ]);

    const upgradedKnown = JSON.parse(readFileSync(knownPath, "utf8"));
    expect(upgradedKnown.other).toEqual(knownObj.other);

    const upgradedMarketplace = JSON.parse(
      readFileSync(
        join(
          configDir,
          "plugins",
          "marketplaces",
          "jig",
          ".claude-plugin",
          "marketplace.json",
        ),
        "utf8",
      ),
    );
    expect(upgradedMarketplace.plugins[0].version).toBe("0.401.0");
    expect(existsSync(staleCache)).toBe(false);
    expect(existsSync(currentCache)).toBe(true);
    expect(existsSync(otherCache)).toBe(true);
  });

  it("accepts the project-scoped jig@jig entries Claude Code adds for a worktree and carries them through an upgrade", () => {
    const root = temp();
    const configDir = join(root, "profile");
    const v1 = makeFakePlugin(root, "0.400.0");
    const v2 = makeFakePlugin(root, "0.401.0");
    expect(claimAccountDirectory(configDir)).toBe(true);
    expect(
      provisionClaudeProviderPlugin(configDir, { pluginRoot: v1 }),
    ).toEqual({ ok: true, value: undefined });

    // A pass run inside a worktree whose settings enable jig@jig makes Claude
    // Code append a project-scoped entry naming Jig's own install.
    const installedPath = join(configDir, "plugins", "installed_plugins.json");
    const installed = JSON.parse(readFileSync(installedPath, "utf8"));
    const projectEntry = {
      scope: "project",
      installPath: v1,
      version: "0.400.0",
      installedAt: "2026-12-11T16:57:41.651Z",
      lastUpdated: "2026-12-11T16:57:41.651Z",
      projectPath: join(root, "worktree"),
    };
    installed.plugins["jig@jig"].push(projectEntry);
    const withProject = JSON.stringify(installed, null, 2);
    writeFileSync(installedPath, withProject);

    // The next launch on the same version accepts it and writes nothing.
    expect(
      provisionClaudeProviderPlugin(configDir, { pluginRoot: v1 }),
    ).toEqual({ ok: true, value: undefined });
    expect(readFileSync(installedPath, "utf8")).toBe(withProject);

    // An upgrade moves the project entry to the new install with the user one.
    expect(
      provisionClaudeProviderPlugin(configDir, { pluginRoot: v2 }),
    ).toEqual({ ok: true, value: undefined });
    const upgraded = JSON.parse(readFileSync(installedPath, "utf8"));
    expect(upgraded.plugins["jig@jig"]).toEqual([
      expect.objectContaining({
        scope: "user",
        installPath: v2,
        version: "0.401.0",
      }),
      expect.objectContaining({
        scope: "project",
        installPath: v2,
        version: "0.401.0",
        installedAt: projectEntry.installedAt,
        projectPath: projectEntry.projectPath,
      }),
    ]);
  });

  it("refuses jig@jig entries beside Jig's own that it did not write or a second user entry", () => {
    const root = temp();
    const plugin = makeFakePlugin(root, "0.400.0");
    const foreign: unknown[] = [
      {
        scope: "project",
        installPath: "/operator/jig",
        version: "0.400.0",
        projectPath: "/w",
      },
      {
        scope: "project",
        installPath: plugin,
        version: "0.1.0",
        projectPath: "/w",
      },
      { scope: "project", installPath: plugin, version: "0.400.0" },
      {
        scope: "local",
        installPath: plugin,
        version: "0.400.0",
        projectPath: "/w",
      },
      { scope: "user", installPath: plugin, version: "0.400.0" },
      {
        scope: "project",
        installPath: plugin,
        version: "0.400.0",
        projectPath: "",
      },
      "jig-project-entry",
      7,
    ];
    for (const [index, extra] of foreign.entries()) {
      const configDir = join(root, `profile-${index}`);
      expect(claimAccountDirectory(configDir)).toBe(true);
      expect(
        provisionClaudeProviderPlugin(configDir, { pluginRoot: plugin }),
      ).toEqual({ ok: true, value: undefined });
      const installedPath = join(
        configDir,
        "plugins",
        "installed_plugins.json",
      );
      const installed = JSON.parse(readFileSync(installedPath, "utf8"));
      installed.plugins["jig@jig"].push(extra);
      const text = JSON.stringify(installed, null, 2);
      writeFileSync(installedPath, text);
      expect(
        provisionClaudeProviderPlugin(configDir, { pluginRoot: plugin }),
      ).toMatchObject({
        ok: false,
        failure: {
          reason: expect.stringContaining("outside Jig's managed profile"),
        },
      });
      expect(readFileSync(installedPath, "utf8")).toBe(text);
    }
  });

  it("preserves operator settings.json when it already enables jig@jig and refuses when it does not", () => {
    const allowedDir = join(temp(), "operator-enabled");
    expect(claimAccountDirectory(allowedDir)).toBe(true);
    const operatorEnabled =
      '{\n  "theme": "dark",\n  "enabledPlugins": {\n    "jig@jig": true\n  }\n}\n';
    writeFileSync(join(allowedDir, "settings.json"), operatorEnabled);

    expect(provisionClaudeProviderPlugin(allowedDir)).toEqual({
      ok: true,
      value: undefined,
    });
    expect(readFileSync(join(allowedDir, "settings.json"), "utf8")).toBe(
      operatorEnabled,
    );

    const disabledDir = join(temp(), "operator-disabled");
    expect(claimAccountDirectory(disabledDir)).toBe(true);
    const operatorDisabled = JSON.stringify({
      enabledPlugins: { "jig@jig": false },
    });
    writeFileSync(join(disabledDir, "settings.json"), operatorDisabled);

    const refusedDisabled = provisionClaudeProviderPlugin(disabledDir);
    expect(refusedDisabled.ok).toBe(false);
    if (!refusedDisabled.ok)
      expect(refusedDisabled.failure.reason).toContain("settings.json");
    expect(readFileSync(join(disabledDir, "settings.json"), "utf8")).toBe(
      operatorDisabled,
    );
    expect(
      existsSync(join(disabledDir, "plugins", "installed_plugins.json")),
    ).toBe(false);

    const customDir = join(temp(), "operator-custom");
    expect(claimAccountDirectory(customDir)).toBe(true);
    const operatorCustom = JSON.stringify({ theme: "dark" });
    writeFileSync(join(customDir, "settings.json"), operatorCustom);

    const refusedCustom = provisionClaudeProviderPlugin(customDir);
    expect(refusedCustom.ok).toBe(false);
    expect(readFileSync(join(customDir, "settings.json"), "utf8")).toBe(
      operatorCustom,
    );
  });

  it("refuses unmanaged jig entries in installed_plugins.json, known_marketplaces.json, and marketplace.json", () => {
    const installedDir = join(temp(), "unmanaged-installed");
    expect(claimAccountDirectory(installedDir)).toBe(true);
    mkdirSync(join(installedDir, "plugins"), { recursive: true });
    const customInstalled = JSON.stringify({
      version: 2,
      plugins: {
        "jig@jig": [
          { scope: "user", installPath: "/operator/jig", version: "0.1.0" },
        ],
      },
    });
    writeFileSync(
      join(installedDir, "plugins", "installed_plugins.json"),
      customInstalled,
    );
    expect(provisionClaudeProviderPlugin(installedDir)).toMatchObject({
      ok: false,
      failure: { reason: expect.stringContaining("installed_plugins.json") },
    });
    expect(
      readFileSync(
        join(installedDir, "plugins", "installed_plugins.json"),
        "utf8",
      ),
    ).toBe(customInstalled);

    const knownDir = join(temp(), "unmanaged-known");
    expect(claimAccountDirectory(knownDir)).toBe(true);
    mkdirSync(join(knownDir, "plugins"), { recursive: true });
    const customKnown = JSON.stringify({
      jig: {
        source: { source: "directory", path: "/operator/marketplace" },
        installLocation: "/operator/marketplace",
      },
    });
    writeFileSync(
      join(knownDir, "plugins", "known_marketplaces.json"),
      customKnown,
    );
    expect(provisionClaudeProviderPlugin(knownDir)).toMatchObject({
      ok: false,
      failure: { reason: expect.stringContaining("known_marketplaces.json") },
    });
    expect(
      readFileSync(
        join(knownDir, "plugins", "known_marketplaces.json"),
        "utf8",
      ),
    ).toBe(customKnown);

    const manifestDir = join(temp(), "unmanaged-manifest");
    expect(claimAccountDirectory(manifestDir)).toBe(true);
    const manifestPath = join(
      manifestDir,
      "plugins",
      "marketplaces",
      "jig",
      ".claude-plugin",
      "marketplace.json",
    );
    mkdirSync(dirname(manifestPath), { recursive: true });
    // Even an identical marketplace.json without .jig-provider-plugin.json is never silently adopted.
    const identicalManifest = `${JSON.stringify(
      {
        name: "jig",
        owner: { name: "Jig" },
        plugins: [{ name: "jig", source: "./", version: INSTALLED_VERSION }],
      },
      null,
      2,
    )}\n`;
    writeFileSync(manifestPath, identicalManifest);
    expect(provisionClaudeProviderPlugin(manifestDir)).toMatchObject({
      ok: false,
      failure: { reason: expect.stringContaining("marketplace.json") },
    });
    expect(readFileSync(manifestPath, "utf8")).toBe(identicalManifest);
    expect(existsSync(join(manifestDir, MANAGED_PLUGIN_STATE))).toBe(false);

    // Operator edit to autoUpdate in known_marketplaces.json is refused instead of overwritten.
    const editedKnownDir = join(temp(), "edited-known");
    expect(claimAccountDirectory(editedKnownDir)).toBe(true);
    expect(provisionClaudeProviderPlugin(editedKnownDir).ok).toBe(true);
    const editedKnownPath = join(
      editedKnownDir,
      "plugins",
      "known_marketplaces.json",
    );
    const editedKnown = JSON.parse(readFileSync(editedKnownPath, "utf8"));
    editedKnown.jig.autoUpdate = true;
    writeFileSync(editedKnownPath, JSON.stringify(editedKnown, null, 2));
    expect(provisionClaudeProviderPlugin(editedKnownDir)).toMatchObject({
      ok: false,
      failure: { reason: expect.stringContaining("known_marketplaces.json") },
    });
  });

  it("rejects symlinked configDir, symlinked marker, file-blocked paths, and pre-write cache symlinks without partial writes", () => {
    const root = temp();

    // Symlinked configDir is refused by claim, ownership, and provisioning.
    const realDir = join(root, "real-dir");
    const linkDir = join(root, "link-dir");
    mkdirSync(realDir, { recursive: true });
    symlinkSync(realDir, linkDir, "junction");
    expect(claimAccountDirectory(linkDir)).toBe(false);
    expect(isOwnedAccountDirectory(linkDir)).toBe(false);
    expect(provisionClaudeProviderPlugin(linkDir).ok).toBe(false);

    // Symlinked .jig-provider-account marker is refused.
    const fakeOwned = join(root, "fake-owned");
    const targetFile = join(root, "marker-target");
    mkdirSync(fakeOwned, { recursive: true });
    writeFileSync(targetFile, "not owned\n");
    symlinkSync(targetFile, join(fakeOwned, OWNED_MARKER));
    expect(isOwnedAccountDirectory(fakeOwned)).toBe(false);
    expect(provisionClaudeProviderPlugin(fakeOwned).ok).toBe(false);

    // Regular file at `plugins` causes ENOTDIR: returns Outcome failure with cause and no throw.
    const fileBlocked = join(root, "file-blocked");
    expect(claimAccountDirectory(fileBlocked)).toBe(true);
    writeFileSync(join(fileBlocked, "plugins"), "not-a-dir");
    const blocked = provisionClaudeProviderPlugin(fileBlocked);
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.failure.cause).toBeDefined();
    expect(existsSync(join(fileBlocked, "settings.json"))).toBe(false);

    // Symlink inside plugins/cache/jig/jig fails BEFORE mutating settings.json or installed_plugins.json.
    const badCache = join(root, "bad-cache");
    const external = join(root, "outside");
    mkdirSync(external, { recursive: true });
    expect(claimAccountDirectory(badCache)).toBe(true);
    mkdirSync(join(badCache, "plugins", "cache", "jig", "jig"), {
      recursive: true,
    });
    symlinkSync(
      external,
      join(badCache, "plugins", "cache", "jig", "jig", "0.1.0"),
      "junction",
    );
    const cacheFailed = provisionClaudeProviderPlugin(badCache);
    expect(cacheFailed.ok).toBe(false);
    expect(existsSync(join(badCache, "settings.json"))).toBe(false);
    expect(
      existsSync(join(badCache, "plugins", "installed_plugins.json")),
    ).toBe(false);
  });

  it("recovers cleanly from multi-transition interrupted upgrades (v1 -> v2 -> v3) and dead-holder locks", () => {
    const root = temp();
    const configDir = join(root, "recover");
    const v1 = makeFakePlugin(root, "0.400.0");
    const v2 = makeFakePlugin(root, "0.401.0");
    const v3 = makeFakePlugin(root, "0.402.0");

    expect(claimAccountDirectory(configDir)).toBe(true);
    expect(
      provisionClaudeProviderPlugin(configDir, { pluginRoot: v1 }),
    ).toEqual({ ok: true, value: undefined });

    // Simulate v1 -> v2 crash after writing state + marketplace.json, before installed_plugins.json.
    const statePath = join(configDir, MANAGED_PLUGIN_STATE);
    const v1State = JSON.parse(readFileSync(statePath, "utf8"));
    const v2Marketplace = `${JSON.stringify(
      {
        name: "jig",
        owner: { name: "Jig" },
        plugins: [{ name: "jig", source: "./", version: "0.401.0" }],
      },
      null,
      2,
    )}\n`;
    const v1Snapshot = {
      pluginVersion: v1State.pluginVersion,
      installPath: v1State.installPath,
      marketplaceLocation: v1State.marketplaceLocation,
      marketplaceContent: v1State.marketplaceContent,
    };
    const v2Snapshot = {
      pluginVersion: "0.401.0",
      installPath: v2,
      marketplaceLocation: v1State.marketplaceLocation,
      marketplaceContent: v2Marketplace,
    };
    writeFileSync(
      statePath,
      JSON.stringify(
        {
          ...v1State,
          ...v2Snapshot,
          previous: [v1Snapshot],
        },
        null,
        2,
      ),
    );
    writeFileSync(
      join(
        configDir,
        "plugins",
        "marketplaces",
        "jig",
        ".claude-plugin",
        "marketplace.json",
      ),
      v2Marketplace,
    );
    // Also place a stale lock carrying a dead process identity.
    writeFileSync(
      join(configDir, ".jig-provider-plugin.lock"),
      `${JSON.stringify({ token: "stale-token", holder: { ...lockIdentity(), pid: 99999999 } })}\n`,
    );

    // Next launch jumps directly to v3 while marketplace.json is v2 and installed_plugins.json is v1.
    expect(
      provisionClaudeProviderPlugin(configDir, { pluginRoot: v3 }),
    ).toEqual({ ok: true, value: undefined });
    const recoveredInstalled = JSON.parse(
      readFileSync(
        join(configDir, "plugins", "installed_plugins.json"),
        "utf8",
      ),
    );
    expect(recoveredInstalled.plugins["jig@jig"][0]).toMatchObject({
      scope: "user",
      installPath: v3,
      version: "0.402.0",
    });
    const finalState = JSON.parse(readFileSync(statePath, "utf8"));
    expect(finalState.previous).toBeUndefined();
    expect(existsSync(join(configDir, ".jig-provider-plugin.lock"))).toBe(
      false,
    );
  });

  it("enforces owned lock release and refuses non-regular lock entries", () => {
    const root = temp();
    const configDir = join(root, "locked");
    expect(claimAccountDirectory(configDir)).toBe(true);

    // An evicted holder's release never removes a successor's lock.
    const first = acquireProfileLock(configDir, ".jig-provider-plugin.lock");
    expect(first.ok).toBe(true);
    const lockPath = join(configDir, ".jig-provider-plugin.lock");
    const successorPayload = `${JSON.stringify({ token: "successor", holder: lockIdentity() })}\n`;
    writeFileSync(lockPath, successorPayload);
    if (first.ok) first.value();
    expect(readFileSync(lockPath, "utf8")).toBe(successorPayload);
    rmSync(lockPath, { force: true });

    // A directory at the lock path fails closed immediately without throwing.
    mkdirSync(lockPath);
    const dirResult = acquireProfileLock(
      configDir,
      ".jig-provider-plugin.lock",
    );
    expect(dirResult.ok).toBe(false);
    expect(existsSync(lockPath)).toBe(true);
  });

  it("prunes only cache versions Jig registered and leaves an operator's entries alone", () => {
    const root = temp();
    const configDir = join(root, "profile");
    const v1 = makeFakePlugin(root, "0.400.0");
    const v2 = makeFakePlugin(root, "0.401.0");
    expect(claimAccountDirectory(configDir)).toBe(true);

    // A pre-existing directory Jig never registered survives first provisioning.
    const unmanagedBefore = join(
      configDir,
      "plugins",
      "cache",
      "jig",
      "jig",
      "0.999.0",
    );
    mkdirSync(unmanagedBefore, { recursive: true });
    writeFileSync(join(unmanagedBefore, "marker"), "operator");
    expect(
      provisionClaudeProviderPlugin(configDir, { pluginRoot: v1 }),
    ).toEqual({ ok: true, value: undefined });
    expect(readFileSync(join(unmanagedBefore, "marker"), "utf8")).toBe(
      "operator",
    );

    // The registered version is pruned on upgrade; an unregistered lookalike is not.
    const registered = join(
      configDir,
      "plugins",
      "cache",
      "jig",
      "jig",
      "0.400.0",
    );
    const unmanaged = join(
      configDir,
      "plugins",
      "cache",
      "jig",
      "jig",
      "0.300.0",
    );
    mkdirSync(registered, { recursive: true });
    mkdirSync(unmanaged, { recursive: true });
    writeFileSync(join(registered, "marker"), "registered");
    writeFileSync(join(unmanaged, "marker"), "unmanaged");
    expect(
      provisionClaudeProviderPlugin(configDir, { pluginRoot: v2 }),
    ).toEqual({ ok: true, value: undefined });
    expect(existsSync(registered)).toBe(false);
    expect(existsSync(unmanaged)).toBe(true);
    expect(readFileSync(join(unmanaged, "marker"), "utf8")).toBe("unmanaged");
  });

  it("never evicts a live holder's lock because it is old, and ages out one it cannot judge", () => {
    const root = temp();
    const configDir = join(root, "age-lock");
    expect(claimAccountDirectory(configDir)).toBe(true);
    const lockPath = join(configDir, ".jig-provider-plugin.lock");

    // A live holder whose lock is far older than the stale age keeps it.
    const livePayload = `${JSON.stringify({ token: "live-token", holder: lockIdentity() })}\n`;
    writeFileSync(lockPath, livePayload);
    const old = new Date(Date.now() - 5 * 60_000);
    utimesSync(lockPath, old, old);
    const contended = acquireProfileLock(
      configDir,
      ".jig-provider-plugin.lock",
    );
    expect(contended.ok).toBe(false);
    if (!contended.ok)
      expect(contended.failure.reason).toContain("timed out waiting");
    expect(readFileSync(lockPath, "utf8")).toBe(livePayload);
    rmSync(lockPath, { force: true });

    // A lock whose holder cannot be judged is broken once it is old.
    writeFileSync(lockPath, "not a lock payload\n");
    utimesSync(lockPath, old, old);
    const recovered = acquireProfileLock(
      configDir,
      ".jig-provider-plugin.lock",
    );
    expect(recovered.ok).toBe(true);
    if (recovered.ok) recovered.value();
    expect(existsSync(lockPath)).toBe(false);
  }, 15_000);

  it("fails closed on unclaimed directories, symlinks escaping configDir, and write errors", () => {
    const root = temp();

    // Unclaimed non-empty directory is never claimed or provisioned.
    const unowned = join(root, "unowned");
    mkdirSync(unowned, { recursive: true });
    writeFileSync(join(unowned, "user-file"), "keep");
    expect(claimAccountDirectory(unowned)).toBe(false);
    expect(provisionClaudeProviderPlugin(unowned).ok).toBe(false);
    expect(existsSync(join(unowned, OWNED_MARKER))).toBe(false);
    expect(existsSync(join(unowned, "settings.json"))).toBe(false);

    // Symlink escaping configDir is refused.
    const linked = join(root, "linked");
    const external = join(root, "external");
    mkdirSync(external, { recursive: true });
    expect(claimAccountDirectory(linked)).toBe(true);
    symlinkSync(external, join(linked, "plugins"), "junction");
    expect(provisionClaudeProviderPlugin(linked).ok).toBe(false);
    expect(existsSync(join(external, "installed_plugins.json"))).toBe(false);

    // Read-only profile directory fails closed on write error.
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const readOnly = join(root, "readonly");
      expect(claimAccountDirectory(readOnly)).toBe(true);
      chmodSync(readOnly, 0o500);
      try {
        expect(provisionClaudeProviderPlugin(readOnly).ok).toBe(false);
      } finally {
        chmodSync(readOnly, 0o700);
      }
    }
  });

  it("retains provisioned Claude Code plugin files across idle session sweeps", async () => {
    const root = temp();
    const configDir = join(root, "profile");
    expect(claimAccountDirectory(configDir)).toBe(true);
    expect(provisionClaudeProviderPlugin(configDir)).toEqual({
      ok: true,
      value: undefined,
    });

    const transcript = join(configDir, "projects", "p", "session-1.jsonl");
    mkdirSync(dirname(transcript), { recursive: true });
    writeFileSync(transcript, "{}\n");

    expect(
      await sweepProviderTranscripts([claudeProviderAccount(configDir)], root),
    ).toEqual(["router"]);
    expect(existsSync(transcript)).toBe(false);
    expect(existsSync(join(configDir, "settings.json"))).toBe(true);
    expect(
      existsSync(join(configDir, "plugins", "installed_plugins.json")),
    ).toBe(true);
    expect(
      existsSync(join(configDir, "plugins", "known_marketplaces.json")),
    ).toBe(true);
    expect(existsSync(join(configDir, MANAGED_PLUGIN_STATE))).toBe(true);
  });
});
