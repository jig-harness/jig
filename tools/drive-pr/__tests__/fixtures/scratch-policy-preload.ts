/**
 * Resolve a scratch driver's policy from a real commit in its object store.
 * The fixture has no fetchable remote; only that external resolution is
 * replaced. Policy parsing and every consumer still run their production code.
 */
import { mock } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { scratchPolicyCommit } from "../scratch-policy-commit.ts";

const policyBaseModule = join(
  import.meta.dir,
  "../../../../packages/harness/src/skills/drive-pr/lib/driver/policy-base.ts",
);
const overlay =
  process.env.JIG_OVERLAY || join(process.cwd(), ".config/jig.yaml");
const yaml = existsSync(overlay) ? readFileSync(overlay, "utf8") : "";
const commit = scratchPolicyCommit(process.cwd(), process.env, yaml);
const actual = await import(policyBaseModule);

mock.module(policyBaseModule, () => ({
  ...actual,
  announcePolicyBase: async () => {
    process.env.DRIVE_PR_POLICY_BASE = commit;
    delete process.env.DRIVE_PR_POLICY_BASE_UNREADABLE;
    delete process.env.DRIVE_PR_POLICY_BOUND;
  },
}));
