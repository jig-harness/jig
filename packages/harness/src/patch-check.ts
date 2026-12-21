// Scope: check that a proposed patch applies cleanly to the order's starting
// commit without touching the working tree or the repository's own objects.
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

const SHA = /^[0-9a-f]{40}$/;
const TIMEOUT_MS = 30_000;
const OUTPUT_BYTES = 8 << 20;

export const isCommitSha = (value: string): boolean => SHA.test(value);

function gitEnv(scratch: string, extra: Readonly<Record<string, string>> = {}) {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: scratch,
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    ...extra,
  };
}

/** Resolve the repository's git common directory from `cwd`. */
export function cwdGitCommonDir(
  cwd: string,
  gitProgram = "/usr/bin/git",
): string | undefined {
  const ran = spawnSync(
    gitProgram,
    [
      "-c",
      "core.hooksPath=/dev/null",
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ],
    {
      cwd,
      env: gitEnv(cwd),
      encoding: "utf8",
      timeout: TIMEOUT_MS,
      maxBuffer: OUTPUT_BYTES,
    },
  );
  if (ran.status !== 0) return undefined;
  const dir = ran.stdout.trim();
  return dir === "" ? undefined : dir;
}

/** Object directories reachable from `gitCommonDir`, resolving any relative alternates. */
function objectAlternates(gitCommonDir: string): string[] {
  const objects = join(gitCommonDir, "objects");
  const list = [objects];
  const file = join(objects, "info", "alternates");
  if (!existsSync(file)) return list;
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    list.push(isAbsolute(line) ? line : resolve(objects, line));
  }
  return list;
}

/** Why `patch` cannot be applied cleanly to `commit`, or undefined when it can. */
export function patchApplyProblem(
  gitCommonDir: string,
  commit: string,
  patch: Buffer,
  allowEmpty: boolean,
  gitProgram = "/usr/bin/git",
): string | undefined {
  if (!isCommitSha(commit))
    return `the starting commit ${commit} is not a 40-character SHA`;
  const scratch = mkdtempSync(join(tmpdir(), "jig-patch-"));
  try {
    mkdirSync(join(scratch, "objects", "info"), { recursive: true });
    mkdirSync(join(scratch, "refs"), { recursive: true });
    writeFileSync(join(scratch, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(
      join(scratch, "objects", "info", "alternates"),
      `${objectAlternates(gitCommonDir).join("\n")}\n`,
    );
    const patchFile = join(scratch, "patch");
    writeFileSync(patchFile, patch, { mode: 0o600 });
    const env = gitEnv(scratch, {
      GIT_DIR: scratch,
      GIT_INDEX_FILE: join(scratch, "index"),
    });
    const run = (...args: string[]) =>
      spawnSync(
        gitProgram,
        ["-c", "core.hooksPath=/dev/null", "-c", "gc.auto=0", ...args],
        {
          env,
          encoding: "utf8",
          timeout: TIMEOUT_MS,
          maxBuffer: OUTPUT_BYTES,
        },
      );
    if (run("read-tree", commit).status !== 0)
      return `the starting commit ${commit} could not be read to check the patch`;
    const applied = run(
      "apply",
      "--cached",
      "--whitespace=nowarn",
      ...(allowEmpty ? ["--allow-empty"] : []),
      "--",
      patchFile,
    );
    if (applied.status !== 0)
      return `the patch does not apply to ${commit}; make it with \`git diff --cached --binary ${commit} --\``;
    if (!allowEmpty) {
      const diff = run("diff-index", "--cached", "--quiet", commit, "--");
      if (diff.status === 0)
        return `the patch changes nothing against ${commit}; stage your changes and run \`git diff --cached --binary ${commit} --\``;
      if (diff.status !== 1)
        return `the patch could not be checked against ${commit}`;
    }
    return undefined;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
