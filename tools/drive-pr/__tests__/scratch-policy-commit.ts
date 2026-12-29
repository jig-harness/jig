import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { requireUnshimmedGit } from "../../../lib/test-helpers/unshimmed-git.ts";
import { shellQuote } from "../../../plugin/shared/cli.ts";
import {
  mergeLayers,
  parseConfigText,
} from "../../../plugin/shared/config-layers.ts";
import { insideTop } from "../../../plugin/shared/repository-path.ts";

const GIT_LOCATION = new Set([
  "GIT_DIR",
  "GIT_COMMON_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
]);

/** Store a policy snapshot, at each of `paths`, in a scratch object database without touching its refs or files. */
export function scratchPolicyCommit(
  cwd: string,
  env: Record<string, string | undefined>,
  yaml: string,
  paths: readonly string[] = [".config/jig.yaml"],
): string {
  const index = join(mkdtempSync(join(tmpdir(), "scratch-index-")), "index");
  const git = (input: string, ...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], {
      cwd,
      env: {
        // `cwd` alone names the database: a location that the caller inherited
        // would store the commit in another repository.
        ...Object.fromEntries(
          Object.entries(env).filter(([key]) => !GIT_LOCATION.has(key)),
        ),
        GIT_INDEX_FILE: index,
        GIT_AUTHOR_NAME: "drive-pr probe",
        GIT_AUTHOR_EMAIL: "probe@example.invalid",
        GIT_COMMITTER_NAME: "drive-pr probe",
        GIT_COMMITTER_EMAIL: "probe@example.invalid",
      },
      stdin: Buffer.from(input),
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(result, 0, `git ${args[0]}`);
    return result.stdout.toString().trim();
  };
  const blob = git(yaml, "hash-object", "-w", "--stdin");
  const entries = paths.map((path) => `100644 blob ${blob}\t${path}\n`);
  git(entries.join(""), "update-index", "--index-info");
  const tree = git("", "write-tree");
  rmSync(dirname(index), { recursive: true });
  return git("", "commit-tree", tree, "-m", "scratch base policy");
}

/** Supply the full fixture policy with the opted-in draft-skipping reviewers. */
export function fixturePolicyEnv(
  cwd: string,
  clean: Record<string, string>,
  env: Record<string, string>,
): Record<string, string> {
  const { JIG__REVIEW__DRAFT_SKIPPING_REVIEWERS: skippers, ...rest } = env;
  const path =
    (rest.JIG_OVERLAY ?? clean.JIG_OVERLAY) || join(cwd, ".config/jig.yaml");
  const values = existsSync(path)
    ? parseConfigText(readFileSync(path, "utf8"), path)
    : {};
  const policy = mergeLayers(
    values,
    parseConfigText(
      `review:\n  draft_skipping_reviewers: ${skippers ?? "[]"}\n`,
      path,
    ),
  );
  // A file in the repository judges as the commit has it, so it is there too.
  const top = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], {
    cwd,
    env: clean,
  });
  expectSpawnExit(top, 0, "git rev-parse");
  const inside = insideTop(top.stdout.toString().trim(), resolve(cwd, path));
  const commit = scratchPolicyCommit(cwd, clean, JSON.stringify(policy), [
    ...new Set([".config/jig.yaml", inside ?? ".config/jig.yaml"]),
  ]);
  return { ...rest, DRIVE_PR_TARGET: "999", DRIVE_PR_POLICY_BASE: commit };
}

/**
 * Give the scratch clone at `cwd` an `origin` with `branches`, the first of
 * them its default, for a driver that resolves its base for real. The remote's address is the
 * forge's `url`, which the product compares with the pull request's. A `git`
 * in `bin` sends its traffic to a local repository instead; `bin` goes on the
 * PATH of the driver. `native` writes that `git` without a POSIX shell.
 */
export function publishScratchBase(
  cwd: string,
  env: Record<string, string | undefined>,
  opts: {
    bin: string;
    url: string;
    /** The commit of each branch, by its name. */
    branches: Record<string, string>;
    native?: boolean;
  },
): void {
  const real = requireUnshimmedGit().replaceAll("\\", "/");
  const remote = `${cwd}-origin`.replaceAll("\\", "/");
  const local = ["-c", `url.${remote}.insteadOf=${opts.url}`];
  const git = (...args: string[]) => {
    const result = Bun.spawnSync([real, ...args], {
      cwd,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(result, 0, `git ${args.join(" ")}`);
  };
  git("init", "-q", "--bare", remote);
  for (const [branch, commit] of Object.entries(opts.branches))
    git("push", "-q", remote, `${commit}:refs/heads/${branch}`);
  git("remote", "add", "origin", opts.url);
  git(...local, "fetch", "-q", "origin");
  git("remote", "set-head", "origin", Object.keys(opts.branches)[0] ?? "");
  // Git also rewrites the address it prints, so that question goes without.
  writeFakeProgram(
    join(opts.bin, "git"),
    opts.native
      ? `#!/usr/bin/env bun
const args = process.argv.slice(2);
const local = args.join(" ").includes("remote get-url") ? [] : ${JSON.stringify(local)};
const done = Bun.spawnSync([${JSON.stringify(real)}, ...local, ...args], {
  stdin: "inherit", stdout: "inherit", stderr: "inherit",
});
process.exit(done.exitCode ?? 1);
`
      : `#!/bin/sh
case "$*" in
  *"remote get-url"*) exec "${real}" "$@" ;;
  *) exec "${real}" ${local.map(shellQuote).join(" ")} "$@" ;;
esac
`,
  );
}
