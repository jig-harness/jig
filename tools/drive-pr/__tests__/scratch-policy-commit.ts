import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  mergeLayers,
  parseConfigText,
} from "../../../plugin/shared/config-layers.ts";

/** Store a policy snapshot in a scratch object database without touching its refs or files. */
export function scratchPolicyCommit(
  cwd: string,
  env: Record<string, string | undefined>,
  yaml: string,
): string {
  const git = (input: string, ...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], {
      cwd,
      env: {
        ...env,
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
  const configTree = git(`100644 blob ${blob}\tjig.yaml\n`, "mktree");
  const rootTree = git(`040000 tree ${configTree}\t.config\n`, "mktree");
  return git("", "commit-tree", rootTree, "-m", "scratch base policy");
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
  const commit = scratchPolicyCommit(cwd, clean, JSON.stringify(policy));
  return { ...rest, DRIVE_PR_TARGET: "999", DRIVE_PR_POLICY_BASE: commit };
}
