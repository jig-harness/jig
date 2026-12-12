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

    expect(localInstalledEntry(env)).toBeNull();

    writeFileSync(
      record,
      JSON.stringify({
        version: 2,
        plugins: { "jig@jig": [{ scope: "user", installPath: v1 }] },
      }),
    );
    expect(localInstalledEntry(env)).toBe(realpathSync(join(v1, "jig.ts")));

    // Same-byte-length update written immediately after must be picked up.
    writeFileSync(
      record,
      JSON.stringify({
        version: 2,
        plugins: { "jig@jig": [{ scope: "user", installPath: v2 }] },
      }),
    );
    expect(localInstalledEntry(env)).toBe(realpathSync(join(v2, "jig.ts")));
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
    expect(localInstalledEntry(env)).toBeNull();

    writeFileSync(
      record,
      JSON.stringify({
        version: 2,
        plugins: { "jig@jig": [{ scope: "project", installPath: copy }] },
      }),
    );
    expect(localInstalledEntry(env)).toBeNull();

    writeFileSync(
      record,
      JSON.stringify({
        version: 2,
        plugins: { "jig@jig": [{ scope: "user", installPath: repo }] },
      }),
    );
    expect(localInstalledEntry(env)).toBeNull();

    writeFileSync(
      record,
      JSON.stringify({
        version: 2,
        plugins: { "jig@jig": [{ scope: "user", installPath: copy }] },
      }),
    );
    expect(localInstalledEntry(env)).toBe(realpathSync(join(copy, "jig.ts")));
  });
});
