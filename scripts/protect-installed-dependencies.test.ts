import { afterAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { protectInstalledDependencies } from "./protect-installed-dependencies.ts";

const script = resolve(import.meta.dir, "protect-installed-dependencies.ts");
const temp = mkdtempSync(join(tmpdir(), "jig-protect-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));

const canWriteAnything =
  process.platform === "win32" || process.getuid?.() === 0;
const refusal =
  process.platform !== "linux"
    ? "skipped: only Linux installs hardlink files from the cache (macOS clones them, so no file is shared and nothing is made read-only)"
    : canWriteAnything
      ? "skipped: this account can write read-only files (root)"
      : null;
const refusalTest = refusal ? test.skip : test;
if (refusal) console.log(refusal);
const unreadableTest = canWriteAnything ? test.skip : test;

function sha(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function mode(file: string): number {
  return statSync(file).mode & 0o777;
}

test("a file shared with another path is made read-only and a private one is left alone", () => {
  if (process.platform === "win32") return;
  const root = join(temp, "unit");
  const shared = join(root, "a", "shared.js");
  const alias = join(temp, "unit-alias.js");
  const priv = join(root, "a", "node_modules", "b", "private.js");
  mkdirSync(join(root, "a", "node_modules", "b"), { recursive: true });
  writeFileSync(shared, "x");
  linkSync(shared, alias);
  writeFileSync(priv, "y");
  const result = protectInstalledDependencies(root);
  expect(result).toEqual({ protectedFiles: 1, skipped: [] });
  expect(mode(shared) & 0o222).toBe(0);
  expect(mode(priv) & 0o200).toBe(0o200);
  expect(protectInstalledDependencies(join(temp, "missing"))).toEqual({
    protectedFiles: 0,
    skipped: [],
  });
});

unreadableTest(
  "an unreadable directory is reported with its error code and fails the run",
  () => {
    const root = join(temp, "node_modules");
    const locked = join(root, "locked");
    mkdirSync(locked, { recursive: true });
    writeFileSync(join(locked, "f.js"), "x");
    chmodSync(locked, 0);
    try {
      const result = protectInstalledDependencies(root);
      expect(result.skipped).toEqual([
        { path: locked, code: "EACCES", action: "read-directory" },
      ]);
      const ran = Bun.spawnSync(["bun", script, temp], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expectSpawnExit(ran, 2);
      const stderr = `${ran.stderr}`;
      expect(stderr).toContain("skipped 1 entries");
      expect(stderr).toContain(`could not read directory ${locked} (EACCES)`);
    } finally {
      chmodSync(locked, 0o755);
    }
  },
);

unreadableTest(
  "a long list of skipped entries is cut to the first few and a total",
  () => {
    const root = join(temp, "many", "node_modules");
    const dirs = [1, 2, 3, 4, 5].map((n) => join(root, `d${n}`));
    for (const dir of dirs) mkdirSync(dir, { recursive: true });
    for (const dir of dirs) chmodSync(dir, 0);
    try {
      const ran = Bun.spawnSync(["bun", script, join(temp, "many")], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expectSpawnExit(ran, 2);
      expect(`${ran.stderr}`).toContain("skipped 5 entries");
      expect(`${ran.stderr}`).toContain("and 2 more");
    } finally {
      for (const dir of dirs) chmodSync(dir, 0o755);
    }
  },
);

/** The cache's copy of the package file `name` (the install tree's hardlink source). */
function cacheCopy(cache: string, name: string): string {
  const found = [...new Bun.Glob(`@T@*/${name}`).scanSync({ cwd: cache })][0];
  if (!found) throw new Error(`no cached ${name} under ${cache}`);
  return join(cache, found);
}

function run(command: string[], cwd: string, env: Record<string, string>) {
  const result = Bun.spawnSync(command, {
    cwd,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

refusalTest(
  "an install through a shared cache leaves the cache and other projects untouched by an edit",
  () => {
    const cache = join(temp, "cache");
    const env = { BUN_INSTALL_CACHE_DIR: cache };
    const source = join(temp, "tiny");
    mkdirSync(source, { recursive: true });
    writeFileSync(
      join(source, "package.json"),
      JSON.stringify({ name: "tiny", version: "1.0.0" }),
    );
    writeFileSync(join(source, "index.js"), "module.exports = 1;\n");
    const packed = run(
      ["bun", "pm", "pack", "--destination", temp],
      source,
      env,
    );
    expectSpawnExit(packed, 0, "bun pm pack");

    const projects = ["one", "two"].map((name) => {
      const dir = join(temp, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({
          name,
          private: true,
          dependencies: { tiny: "file:../tiny-1.0.0.tgz" },
          scripts: { postinstall: `bun ${script}` },
        }),
      );
      expectSpawnExit(run(["bun", "install"], dir, env), 0, `install ${name}`);
      return join(dir, "node_modules", "tiny", "index.js");
    });
    const [one, two] = projects as [string, string];
    const before = sha(two);
    const cached = cacheCopy(cache, "index.js");
    expect(statSync(cached).ino).toBe(statSync(one).ino);
    expect(statSync(cached).ino).toBe(statSync(two).ino);
    expect(mode(one) & 0o222).toBe(0);
    expect(statSync(one).nlink).toBeGreaterThan(1);

    expect(() => writeFileSync(one, "tampered\n")).toThrow(/EACCES|EPERM/);

    // A write that replaces the file changes this project's entry only.
    const replacement = `${one}.new`;
    writeFileSync(replacement, "replaced\n");
    renameSync(replacement, one);
    expect(readFileSync(one, "utf8")).toBe("replaced\n");

    expect(sha(two)).toBe(before);
    expect(sha(cached)).toBe(before);
    expect(readFileSync(two, "utf8")).toBe("module.exports = 1;\n");
  },
  60_000,
);

/** The postinstall hook the production website manifest declares. */
function websitePostinstall(): string {
  const pkg = JSON.parse(
    readFileSync(join(import.meta.dir, "../website/package.json"), "utf8"),
  ) as { scripts?: Record<string, string> };
  const hook = pkg.scripts?.postinstall;
  if (typeof hook !== "string")
    throw new Error("website/package.json declares no postinstall");
  return hook;
}

test("the website's install declares the protection postinstall", () => {
  expect(websitePostinstall()).toBe(
    "bun ../scripts/protect-installed-dependencies.ts",
  );
});

refusalTest(
  "the website's relative postinstall makes its shared files read-only",
  () => {
    const base = join(temp, "website-root");
    const scriptsDir = join(base, "scripts");
    const website = join(base, "website");
    const cache = join(temp, "website-cache");
    mkdirSync(scriptsDir, { recursive: true });
    mkdirSync(website, { recursive: true });
    copyFileSync(script, join(scriptsDir, "protect-installed-dependencies.ts"));
    const source = join(temp, "website-tiny");
    mkdirSync(source, { recursive: true });
    writeFileSync(
      join(source, "package.json"),
      JSON.stringify({ name: "tiny", version: "1.0.0" }),
    );
    writeFileSync(join(source, "index.js"), "module.exports = 1;\n");
    const env = { BUN_INSTALL_CACHE_DIR: cache };
    expectSpawnExit(
      run(["bun", "pm", "pack", "--destination", base], source, env),
      0,
      "bun pm pack",
    );
    writeFileSync(
      join(website, "package.json"),
      JSON.stringify({
        name: "website",
        private: true,
        dependencies: { tiny: "file:../tiny-1.0.0.tgz" },
        scripts: {
          postinstall: websitePostinstall(),
        },
      }),
    );
    expectSpawnExit(
      run(["bun", "install"], website, env),
      0,
      "install website",
    );
    const installed = join(website, "node_modules", "tiny", "index.js");
    expect(mode(installed) & 0o222).toBe(0);
    expect(statSync(installed).nlink).toBeGreaterThan(1);
    expect(statSync(installed).ino).toBe(
      statSync(cacheCopy(cache, "index.js")).ino,
    );
  },
  60_000,
);
