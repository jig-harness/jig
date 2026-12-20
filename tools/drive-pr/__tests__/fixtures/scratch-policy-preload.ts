/**
 * Resolve a scratch driver's policy from a real commit in its object store.
 * The fixture has no fetchable remote; only that external resolution is
 * replaced. Policy parsing and every consumer still run their production code.
 */
import { mock } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";

const policyBaseModule = join(
  import.meta.dir,
  "../../../../packages/harness/src/skills/drive-pr/lib/driver/policy-base.ts",
);
const overlay =
  process.env.JIG_OVERLAY ?? join(process.cwd(), ".config/jig.yaml");
const yaml = readFileSync(overlay, "utf8");
const git = (input: string, ...args: string[]) => {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: process.cwd(),
    env: {
      ...process.env,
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
const commit = git("", "commit-tree", rootTree, "-m", "scratch base policy");
const actual = await import(policyBaseModule);

async function exportPolicyBase() {
  process.env.DRIVE_PR_POLICY_BASE = commit;
  delete process.env.DRIVE_PR_POLICY_BASE_UNREADABLE;
  delete process.env.DRIVE_PR_POLICY_BOUND;
  return { commit };
}

mock.module(policyBaseModule, () => ({
  ...actual,
  exportPolicyBase,
  announcePolicyBase: async () => {
    await exportPolicyBase();
  },
}));
