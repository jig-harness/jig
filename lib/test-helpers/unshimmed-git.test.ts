import { afterEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { expectSpawnExit } from "./expect-spawn-exit.ts";
import { requireUnshimmedGit, unshimmedGit } from "./unshimmed-git.ts";
import { skipsOnWindows } from "./windows-skip.ts";

const ROOT = resolve(import.meta.dir, "../..");

/** Files whose lookup never becomes a stand-in's target on a shimmed host. */
const ALLOWED = new Set([
  "lib/test-helpers/unshimmed-git.test.ts",
  // Native Windows only, where no shim scripts are installed.
  "tools/plugin/git-bash.test.ts",
  "tools/drive-pr/__tests__/round-plan-cli.test.ts",
  // Names the command as data its guard classifies.
  "plugin/hooks/__tests__/drive-pass-guard.test.ts",
]);

/** A live lookup of git: `Bun.which` in any quoting, destructured `which`, or the shell's `command -v git`. */
export const DIRECT_LOOKUP =
  /(?:Bun\.which|\bwhich)\s*\(\s*["'`]git["'`]|command -v git/;

/** The lookup outside comments, so a comment spelling it does not count. */
export function liveLookups(source: string): boolean {
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
  return DIRECT_LOOKUP.test(code);
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

describe("unshimmedGit", () => {
  it.skipIf(skipsOnWindows("powershell", "POSIX executable bits"))(
    "looks past a pass-guard shim directory",
    () => {
      const root = mkdtempSync(join(tmpdir(), "unshimmed-git-"));
      roots.push(root);
      const [shim, real] = ["jig-pass-guard-x", "real"].map((name) => {
        const dir = join(root, name);
        mkdirSync(dir);
        writeFileSync(join(dir, "git"), "#!/bin/sh\n");
        chmodSync(join(dir, "git"), 0o755);
        for (const file of ["config.json", "bunfig.toml"])
          writeFileSync(join(dir, file), "");
        return dir;
      }) as [string, string];
      expect(unshimmedGit([shim, real].join(delimiter))).toBe(
        join(real, "git"),
      );
    },
  );

  it("skips only directories the installer made, whatever their spelling", () => {
    const root = mkdtempSync(join(tmpdir(), "unshimmed-git-"));
    roots.push(root);
    const make = (name: string, files: string[]) => {
      const dir = join(root, name);
      mkdirSync(dir);
      for (const file of files) {
        writeFileSync(join(dir, file), "#!/bin/sh\n");
        chmodSync(join(dir, file), 0o755);
      }
      return dir;
    };
    const shim = make("jig-pass-guard-a", [
      "git",
      "config.json",
      "bunfig.toml",
    ]);
    const plain = make("jig-pass-guard-plain", ["git"]);
    expect(unshimmedGit(`${shim}/.${delimiter}${plain}`)).toBe(
      join(plain, "git"),
    );
    expect(() => requireUnshimmedGit(shim)).toThrow();
    const wrapper = make("wrapper", ["git"]);
    expect(unshimmedGit([wrapper, shim, plain].join(delimiter))).toBe(
      join(plain, "git"),
    );
  });

  it("detects live lookups and ignores comments", () => {
    for (const live of [
      'Bun.which("git")',
      "Bun.which('git', { PATH })",
      'const { which } = Bun;\nwhich(\n  "git",\n)',
      '"-c", "command -v git"',
    ])
      expect(liveLookups(live)).toBe(true);
    expect(liveLookups('// Bun.which("git") is not allowed')).toBe(false);
    expect(liveLookups("unshimmedGit()")).toBe(false);
  });

  it("is how every tracked test file finds git", () => {
    const listed = Bun.spawnSync(
      [
        "git",
        "ls-files",
        "--",
        "*.test.ts",
        "*/__tests__/*.ts",
        // Fixtures here often have neither name.
        "tools/packages/*.ts",
      ],
      { cwd: ROOT },
    );
    expectSpawnExit(listed, 0, "git ls-files");
    const offenders: string[] = [];
    for (const path of listed.stdout.toString().split("\n")) {
      if (path === "" || ALLOWED.has(path) || !existsSync(join(ROOT, path)))
        continue;
      if (liveLookups(readFileSync(join(ROOT, path), "utf8")))
        offenders.push(path);
    }
    expect(offenders.sort()).toEqual([]);
  });
});
