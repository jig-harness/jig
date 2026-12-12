import { afterEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localInstalledEntry } from "../copy-watch.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-copy-watch-"));
  dirs.push(dir);
  return dir;
}

/** The recorded programs the launcher consults: Claude Code first, then Codex. */
const CLAUDE = { claude: "/usr/bin/claude" };

describe("localInstalledEntry", () => {
  it("resolves user-scope installed jig.ts from CLAUDE_CONFIG_DIR and observes rapid same-size updates", () => {
    const root = tempDir();
    const configDir = join(root, "claude-config");
    const pluginsDir = join(configDir, "plugins");
    const v1 = join(root, "cache", "1.0.1");
    const v2 = join(root, "cache", "1.0.2");
    mkdirSync(pluginsDir, { recursive: true });
    mkdirSync(v1, { recursive: true });
    mkdirSync(v2, { recursive: true });
    writeFileSync(join(v1, "jig.ts"), "// v1\n");
    writeFileSync(join(v2, "jig.ts"), "// v2\n");

    const record = join(pluginsDir, "installed_plugins.json");
    const env = { CLAUDE_CONFIG_DIR: configDir } as NodeJS.ProcessEnv;

    expect(localInstalledEntry(CLAUDE, env)).toBeNull();

    writeFileSync(
      record,
      JSON.stringify({
        version: 2,
        plugins: { "jig@jig": [{ scope: "user", installPath: v1 }] },
      }),
    );
    expect(localInstalledEntry(CLAUDE, env)).toBe(
      realpathSync(join(v1, "jig.ts")),
    );

    // Same-byte-length update written immediately after must be picked up.
    writeFileSync(
      record,
      JSON.stringify({
        version: 2,
        plugins: { "jig@jig": [{ scope: "user", installPath: v2 }] },
      }),
    );
    expect(localInstalledEntry(CLAUDE, env)).toBe(
      realpathSync(join(v2, "jig.ts")),
    );
  });

  it("honors CLAUDE_CODE_PLUGIN_CACHE_DIR and falls back on malformed, non-user, or in-checkout paths", () => {
    const root = tempDir();
    const cacheDir = join(root, "custom-cache");
    const copy = join(root, "copy");
    const repo = join(root, "checkout");
    mkdirSync(cacheDir, { recursive: true });
    mkdirSync(copy, { recursive: true });
    mkdirSync(join(repo, ".git"), { recursive: true });
    writeFileSync(join(copy, "jig.ts"), "// copy\n");
    writeFileSync(join(repo, "jig.ts"), "// repo\n");

    const record = join(cacheDir, "installed_plugins.json");
    const env = {
      CLAUDE_CODE_PLUGIN_CACHE_DIR: cacheDir,
      CLAUDE_CONFIG_DIR: join(root, "ignored"),
    } as NodeJS.ProcessEnv;

    writeFileSync(record, "{bad json");
    expect(localInstalledEntry(CLAUDE, env)).toBeNull();

    writeFileSync(
      record,
      JSON.stringify({
        version: 2,
        plugins: { "jig@jig": [{ scope: "project", installPath: copy }] },
      }),
    );
    expect(localInstalledEntry(CLAUDE, env)).toBeNull();

    writeFileSync(
      record,
      JSON.stringify({
        version: 2,
        plugins: { "jig@jig": [{ scope: "user", installPath: repo }] },
      }),
    );
    expect(localInstalledEntry(CLAUDE, env)).toBeNull();

    writeFileSync(
      record,
      JSON.stringify({
        version: 2,
        plugins: { "jig@jig": [{ scope: "user", installPath: copy }] },
      }),
    );
    expect(localInstalledEntry(CLAUDE, env)).toBe(
      realpathSync(join(copy, "jig.ts")),
    );
  });

  it("prefers an in-place install's readFromFolder, as the launcher does, over its cache installPath", () => {
    const root = tempDir();
    const cacheDir = join(root, "plugins");
    const inPlace = join(root, "local-plugin");
    const cache = join(root, "cache", "0.409.2");
    mkdirSync(cacheDir, { recursive: true });
    mkdirSync(inPlace, { recursive: true });
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(inPlace, "jig.ts"), "// in place\n");
    writeFileSync(join(cache, "jig.ts"), "// cache\n");

    const env = { CLAUDE_CODE_PLUGIN_CACHE_DIR: cacheDir } as NodeJS.ProcessEnv;
    writeFileSync(
      join(cacheDir, "installed_plugins.json"),
      JSON.stringify({
        version: 2,
        plugins: {
          "jig@jig": [
            { scope: "user", readFromFolder: inPlace, installPath: cache },
          ],
        },
      }),
    );
    expect(localInstalledEntry(CLAUDE, env)).toBe(
      realpathSync(join(inPlace, "jig.ts")),
    );
  });

  it("returns null when Claude Code is not a recorded program, leaving a Codex-only host to the CLI listing", () => {
    const root = tempDir();
    const cacheDir = join(root, "plugins");
    const copy = join(root, "cache", "0.409.2");
    mkdirSync(cacheDir, { recursive: true });
    mkdirSync(copy, { recursive: true });
    writeFileSync(join(copy, "jig.ts"), "// copy\n");

    writeFileSync(
      join(cacheDir, "installed_plugins.json"),
      JSON.stringify({
        version: 2,
        plugins: { "jig@jig": [{ scope: "user", installPath: copy }] },
      }),
    );
    const env = { CLAUDE_CODE_PLUGIN_CACHE_DIR: cacheDir } as NodeJS.ProcessEnv;
    expect(localInstalledEntry({ codex: "/usr/bin/codex" }, env)).toBeNull();
  });
});
