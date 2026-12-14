import { afterEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { unshimmedGit } from "./unshimmed-git.ts";
import { skipsOnWindows } from "./windows-skip.ts";

const ROOT = resolve(import.meta.dir, "../..");

/** Files whose lookup never becomes a stand-in's target on a shimmed host. */
const ALLOWED = new Set([
  "lib/test-helpers/unshimmed-git.test.ts",
  // Native Windows only, where no shim scripts are installed.
  "tools/plugin/git-bash.test.ts",
  "plugin/skills/drive-pr/__tests__/round-plan-cli.test.ts",
]);

const DIRECT_LOOKUP = /Bun\.which\("git"|"-c", "command -v git"/;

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
        return dir;
      }) as [string, string];
      expect(unshimmedGit([shim, real].join(delimiter))).toBe(
        join(real, "git"),
      );
    },
  );

  it("is how every test file finds git", () => {
    const offenders: string[] = [];
    for (const pattern of ["**/*.test.ts", "**/__tests__/**/*.ts"])
      for (const file of new Bun.Glob(pattern).scanSync({ cwd: ROOT })) {
        const path = file.replaceAll("\\", "/");
        if (path.includes("node_modules/") || ALLOWED.has(path)) continue;
        if (DIRECT_LOOKUP.test(readFileSync(join(ROOT, path), "utf8")))
          offenders.push(path);
      }
    expect([...new Set(offenders)].sort()).toEqual([]);
  });
});
