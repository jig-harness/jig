import { expect, test } from "bun:test";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import {
  recordRelease,
  writeClaudeFake,
  writeManifest,
} from "../../../lib/test-helpers/release-record.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import {
  readClaudeLocalInstall,
  readClaudeLocalMarketplace,
  readCodexLocalInstall,
  readCodexLocalMarketplace,
} from "../released-copy.ts";

const POSIX = skipsOnWindows(
  "powershell",
  "launcher release verification tests use POSIX executables and modes",
);

function scratch(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "launcher-manifests-")));
}

function installedLauncher(root: string): {
  dir: string;
  launcher: string;
  config: string;
} {
  const dir = join(root, "launcher");
  mkdirSync(dir);
  for (const name of ["launcher.ts", "released-copy.ts", "bunfig.toml"])
    copyFileSync(resolve(import.meta.dir, "..", name), join(dir, name));
  return {
    dir,
    launcher: join(dir, "launcher.ts"),
    config: join(dir, "bunfig.toml"),
  };
}

function pluginCopy(
  root: string,
  rel: string,
  log: string,
  version = "1.2.3",
): string {
  const directory = join(root, rel);
  mkdirSync(join(directory, "gc"), { recursive: true });
  writeFileSync(join(directory, "gc", "bunfig.toml"), "");
  writeFileSync(
    join(directory, "jig.ts"),
    `const fs = require("node:fs");
if (process.argv[2] === "upgrade") console.log(JSON.stringify({ outcome: "withheld", detail: "recent", at: "2026-12-12T00:00:00.000Z" }));
else fs.appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(" ") + "\\n");
`,
  );
  writeManifest(directory, version);
  return realpathSync(directory);
}

/** A fake agent executable that records any call and exits 99 so a happy-path local read proves zero CLI spawns. */
function writeTrapProgram(path: string, marker: string): void {
  writeFakeProgram(
    path,
    `#!/usr/bin/env bun
require("node:fs").appendFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join(" ") + "\\n");
process.exit(99);
`,
  );
}

function writeClaudeManifests(
  pluginsDir: string,
  options: {
    installPath: string;
    version?: string;
    clone: string;
    source?: string;
    readFromFolder?: string;
  },
): void {
  mkdirSync(pluginsDir, { recursive: true });
  writeFileSync(
    join(pluginsDir, "installed_plugins.json"),
    JSON.stringify({
      version: 2,
      plugins: {
        "jig@jig": [
          {
            scope: "user",
            installPath: options.installPath,
            version: options.version ?? "1.2.3",
            ...(options.readFromFolder
              ? { readFromFolder: options.readFromFolder }
              : {}),
          },
        ],
      },
    }),
  );
  writeFileSync(
    join(pluginsDir, "known_marketplaces.json"),
    JSON.stringify({
      jig: {
        source: {
          source: options.source ?? "git",
          url: "https://github.com/jig-harness/jig.git",
          ref: "latest",
        },
        installLocation: options.clone,
      },
    }),
  );
}

test("local readers parse valid Claude and Codex metadata and return null on malformed or ambiguous files", () => {
  const root = scratch();
  const claudeDir = join(root, ".claude");
  const pluginsDir = join(claudeDir, "plugins");
  const copy = join(root, "copy");
  const clone = join(root, "clone");
  mkdirSync(copy, { recursive: true });
  writeFileSync(join(copy, "jig.ts"), "");
  writeManifest(copy, "1.2.3");
  recordRelease(clone, copy);
  writeClaudeManifests(pluginsDir, { installPath: copy, clone });

  const env = {
    CLAUDE_CONFIG_DIR: claudeDir,
    CLAUDE_CODE_PLUGIN_CACHE_DIR: "",
  };
  expect(readClaudeLocalInstall(env)).toEqual({
    directory: copy,
    inPlace: false,
    version: "1.2.3",
  });
  expect(readClaudeLocalMarketplace(env)).toEqual({ root: clone, git: true });

  // CLAUDE_CODE_PLUGIN_CACHE_DIR overrides CLAUDE_CONFIG_DIR/plugins.
  const overridePlugins = join(root, "cache-plugins");
  writeClaudeManifests(overridePlugins, {
    installPath: copy,
    version: "2.0.0",
    clone,
  });
  expect(
    readClaudeLocalInstall({
      CLAUDE_CONFIG_DIR: claudeDir,
      CLAUDE_CODE_PLUGIN_CACHE_DIR: overridePlugins,
    }),
  ).toEqual({
    directory: copy,
    inPlace: false,
    version: "2.0.0",
  });

  // Malformed JSON returns null so callers fall back to the CLI.
  writeFileSync(join(pluginsDir, "installed_plugins.json"), "{broken");
  expect(readClaudeLocalInstall(env)).toBeNull();
  writeFileSync(join(pluginsDir, "known_marketplaces.json"), "{broken");
  expect(readClaudeLocalMarketplace(env)).toBeNull();

  // Codex: single version directory + git marketplace in config.toml.
  const codexHome = join(root, ".codex");
  const codexCopy = join(codexHome, "plugins", "cache", "jig", "jig", "1.2.3");
  mkdirSync(codexCopy, { recursive: true });
  writeFileSync(join(codexCopy, "jig.ts"), "");
  writeManifest(codexCopy, "1.2.3");
  const codexClone = join(codexHome, ".tmp", "marketplaces", "jig");
  recordRelease(codexClone, codexCopy);
  writeFileSync(
    join(codexHome, "config.toml"),
    `[plugins."jig@jig"]\nenabled = true\n\n[marketplaces.jig]\nsource_type = "git"\nsource = "https://github.com/jig-harness/jig.git"\nref = "latest"\n`,
  );
  expect(readCodexLocalInstall(codexHome, {})).toEqual({
    directory: codexCopy,
    inPlace: false,
    version: "1.2.3",
  });
  expect(readCodexLocalMarketplace(codexHome, {})).toEqual({
    root: codexClone,
    git: true,
  });

  // A cache directory alone is not an enabled plugin installation.
  writeFileSync(
    join(codexHome, "config.toml"),
    `[plugins."jig@jig"]\nenabled = false\n\n[marketplaces.jig]\nsource_type = "git"\n`,
  );
  expect(readCodexLocalInstall(codexHome, {})).toBeNull();
  writeFileSync(
    join(codexHome, "config.toml"),
    `[plugins."jig@jig"]\nenabled = true\n\n[marketplaces.jig]\nsource_type = "git"\n`,
  );

  // Multiple cached versions are ambiguous -> null so callers ask `codex`.
  mkdirSync(join(codexHome, "plugins", "cache", "jig", "jig", "1.2.4"), {
    recursive: true,
  });
  expect(readCodexLocalInstall(codexHome, {})).toBeNull();

  const nonRegularHome = join(root, "non-regular-codex");
  mkdirSync(join(nonRegularHome, "config.toml"), { recursive: true });
  expect(readCodexLocalInstall(nonRegularHome, {})).toBeNull();

  writeFileSync(
    join(codexHome, "config.toml"),
    " ".repeat(4 * 1024 * 1024 + 1),
  );
  expect(readCodexLocalMarketplace(codexHome, {})).toBeNull();
});

test.skipIf(POSIX)(
  "launcher verifies and runs a released Claude plugin from local manifests without spawning claude",
  () => {
    const root = scratch();
    const log = join(root, "runs.log");
    const copy = pluginCopy(root, "copy", log);
    const clone = join(root, "clone");
    recordRelease(clone, copy);
    const claudeDir = join(root, ".claude");
    writeClaudeManifests(join(claudeDir, "plugins"), {
      installPath: copy,
      clone,
    });
    const { launcher, config } = installedLauncher(root);
    const trap = join(root, "claude");
    const marker = join(root, "trap.log");
    writeTrapProgram(trap, marker);

    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        `--config=${config}`,
        launcher,
        `--claude=${trap}`,
        "--",
        "gc",
        "--scheduled",
      ],
      {
        env: {
          ...process.env,
          CLAUDE_CONFIG_DIR: claudeDir,
          CLAUDE_CODE_PLUGIN_CACHE_DIR: undefined,
          CODEX_HOME: join(root, ".codex"),
          JIG_LAUNCHER_ROLE: undefined,
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 30_000,
      },
    );
    expectSpawnExit(result, 0);
    expect(readFileSync(log, "utf8").trim()).toBe("gc --scheduled");
    expect(existsSync(marker)).toBe(false);
  },
);

test.skipIf(POSIX)(
  "launcher verifies and runs a released Codex plugin from local config and cache without spawning codex",
  () => {
    const root = scratch();
    const log = join(root, "runs.log");
    const codexHome = join(root, ".codex");
    const copy = pluginCopy(
      codexHome,
      join("plugins", "cache", "jig", "jig", "1.2.3"),
      log,
    );
    const clone = join(codexHome, ".tmp", "marketplaces", "jig");
    recordRelease(clone, copy);
    writeFileSync(
      join(codexHome, "config.toml"),
      `[plugins."jig@jig"]\nenabled = true\n\n[marketplaces.jig]\nsource_type = "git"\nsource = "https://github.com/jig-harness/jig.git"\nref = "latest"\n`,
    );
    const { launcher, config } = installedLauncher(root);
    const trap = join(root, "codex");
    const marker = join(root, "trap.log");
    writeTrapProgram(trap, marker);

    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        `--config=${config}`,
        launcher,
        `--codex=${trap}`,
        "--",
        "gc",
        "--scheduled",
      ],
      {
        env: {
          ...process.env,
          CLAUDE_CONFIG_DIR: join(root, ".claude"),
          CLAUDE_CODE_PLUGIN_CACHE_DIR: undefined,
          CODEX_HOME: codexHome,
          JIG_LAUNCHER_ROLE: undefined,
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 30_000,
      },
    );
    expectSpawnExit(result, 0);
    expect(readFileSync(log, "utf8").trim()).toBe("gc --scheduled");
    expect(existsSync(marker)).toBe(false);
  },
);

test.skipIf(POSIX)(
  "launcher falls back to Codex when its cache has ambiguous versions",
  () => {
    const root = scratch();
    const log = join(root, "runs.log");
    const codexHome = join(root, ".codex");
    const copy = pluginCopy(
      codexHome,
      join("plugins", "cache", "jig", "jig", "1.2.3"),
      log,
    );
    const clone = join(codexHome, ".tmp", "marketplaces", "jig");
    recordRelease(clone, copy);
    mkdirSync(join(codexHome, "plugins", "cache", "jig", "jig", "1.2.4"), {
      recursive: true,
    });
    writeFileSync(
      join(codexHome, "config.toml"),
      `[plugins."jig@jig"]\nenabled = true\n\n[marketplaces.jig]\nsource_type = "git"\n`,
    );
    const { launcher, config } = installedLauncher(root);
    const codex = join(root, "codex");
    writeFakeProgram(
      codex,
      `#!/usr/bin/env bun
console.log(JSON.stringify({ installed: [{ pluginId: "jig@jig", version: "1.2.3" }] }));
`,
    );
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        `--config=${config}`,
        launcher,
        `--codex=${codex}`,
        "--",
        "gc",
        "--scheduled",
      ],
      {
        env: {
          ...process.env,
          CLAUDE_CONFIG_DIR: join(root, ".claude"),
          CODEX_HOME: codexHome,
          JIG_LAUNCHER_ROLE: undefined,
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 30_000,
      },
    );
    expectSpawnExit(result, 0);
    expect(readFileSync(log, "utf8").trim()).toBe("gc --scheduled");
  },
);

test.skipIf(POSIX)(
  "launcher refuses modified, in-place, local-marketplace, and in-checkout copies read from local manifests",
  () => {
    const root = scratch();
    const log = join(root, "runs.log");
    const copy = pluginCopy(root, "copy", log);
    const clone = join(root, "clone");
    recordRelease(clone, copy);
    const claudeDir = join(root, ".claude");
    const pluginsDir = join(claudeDir, "plugins");
    const { dir, launcher, config } = installedLauncher(root);
    const trap = join(root, "claude");
    const marker = join(root, "trap.log");
    writeTrapProgram(trap, marker);
    const run = () =>
      Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          `--config=${config}`,
          launcher,
          `--claude=${trap}`,
          "--",
          "gc",
          "--scheduled",
        ],
        {
          env: {
            ...process.env,
            CLAUDE_CONFIG_DIR: claudeDir,
            CLAUDE_CODE_PLUGIN_CACHE_DIR: undefined,
            CODEX_HOME: join(root, ".codex"),
            JIG_LAUNCHER_ROLE: undefined,
          },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 30_000,
        },
      );
    const refusal = () =>
      JSON.parse(readFileSync(join(dir, "refusal.json"), "utf8")) as {
        code: string;
        reason: string;
      };

    // 1. Modified copy refused without spawning claude.
    writeClaudeManifests(pluginsDir, { installPath: copy, clone });
    appendFileSync(join(copy, "jig.ts"), " ");
    expectSpawnExit(run(), 1);
    expect(refusal().code).toBe("modified-copy");
    expect(existsSync(marker)).toBe(false);

    // 2. Version mismatch in installed_plugins.json refused without spawning claude.
    writeClaudeManifests(pluginsDir, {
      installPath: copy,
      version: "1.2.4",
      clone,
    });
    expectSpawnExit(run(), 1);
    expect(refusal().code).toBe("modified-copy");
    expect(refusal().reason).toContain("reports 1.2.4 installed");
    expect(existsSync(marker)).toBe(false);

    // 3. Loaded in place refused without spawning claude.
    writeClaudeManifests(pluginsDir, {
      installPath: "/unused",
      clone,
      readFromFolder: copy,
    });
    expectSpawnExit(run(), 1);
    expect(refusal().code).toBe("loaded-in-place");
    expect(existsSync(marker)).toBe(false);

    // 4. Local-folder marketplace falls back for install lookup and refuses as non-Git without spawning marketplace list.
    const listOnlyClaude = join(root, "list-only-claude");
    const marketMarker = join(root, "market-trap.log");
    writeFakeProgram(
      listOnlyClaude,
      `#!/usr/bin/env bun
if (process.argv[3] === "marketplace") {
  require("node:fs").appendFileSync(${JSON.stringify(marketMarker)}, process.argv.slice(2).join(" ") + "\\n");
  process.exit(99);
}
console.log(JSON.stringify([{ id: "jig@jig", scope: "user", installPath: ${JSON.stringify(copy)} }]));
`,
    );
    writeClaudeManifests(pluginsDir, {
      installPath: copy,
      clone,
      source: "directory",
    });
    const localMarket = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        `--config=${config}`,
        launcher,
        `--claude=${listOnlyClaude}`,
        "--",
        "gc",
        "--scheduled",
      ],
      {
        env: {
          ...process.env,
          CLAUDE_CONFIG_DIR: claudeDir,
          CLAUDE_CODE_PLUGIN_CACHE_DIR: undefined,
          CODEX_HOME: join(root, ".codex"),
          JIG_LAUNCHER_ROLE: undefined,
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 30_000,
      },
    );
    expectSpawnExit(localMarket, 1);
    expect(refusal().code).toBe("no-release-record");
    expect(refusal().reason).toContain("a local folder, not a Git source");
    expect(existsSync(marketMarker)).toBe(false);

    // 5. Copy inside a git checkout refused without spawning claude.
    const checkout = join(root, "repo");
    mkdirSync(join(checkout, ".git"), { recursive: true });
    const inside = pluginCopy(checkout, "inside", log);
    writeClaudeManifests(pluginsDir, { installPath: inside, clone });
    const inCheckout = run();
    expectSpawnExit(inCheckout, 1);
    expect(inCheckout.stderr.toString()).toContain("inside a checkout");
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(log)).toBe(false);
  },
);

test.skipIf(POSIX)(
  "launcher falls back to the agent CLI when local manifests are malformed or non-git",
  () => {
    const root = scratch();
    const log = join(root, "runs.log");
    const copy = pluginCopy(root, "copy", log);
    const clone = join(root, "clone");
    recordRelease(clone, copy);
    const claudeDir = join(root, ".claude");
    const pluginsDir = join(claudeDir, "plugins");
    mkdirSync(pluginsDir, { recursive: true });
    writeFileSync(join(pluginsDir, "installed_plugins.json"), "{not-json");
    writeFileSync(join(pluginsDir, "known_marketplaces.json"), "{not-json");

    const claude = join(root, "claude");
    writeClaudeFake(claude, { install: JSON.stringify(copy), clone });
    const { launcher, config } = installedLauncher(root);
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        `--config=${config}`,
        launcher,
        `--claude=${claude}`,
        "--",
        "gc",
        "--scheduled",
      ],
      {
        env: {
          ...process.env,
          CLAUDE_CONFIG_DIR: claudeDir,
          CLAUDE_CODE_PLUGIN_CACHE_DIR: undefined,
          CODEX_HOME: join(root, ".codex"),
          JIG_LAUNCHER_ROLE: undefined,
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 30_000,
      },
    );
    expectSpawnExit(result, 0);
    expect(readFileSync(log, "utf8").trim()).toBe("gc --scheduled");
  },
);
