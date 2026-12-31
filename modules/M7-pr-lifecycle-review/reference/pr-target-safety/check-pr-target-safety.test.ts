import { test } from "bun:test";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
const fixture = (name: string) => join(import.meta.dir, "fixtures", name);
const cases: [string, number, string][] = [
  ["safe/base-checkout-review.yml", 0, "token"],
  ["safe/base-sha-run.yml", 0, "token"],
  ["safe/issue-comment-base.yml", 0, "token"],
  ["safe/labeler-data-only.yml", 0, "token"],
  ["safe/plain-pull-request.yml", 0, "token"],
  ["safe/workflow-run-base.yml", 0, "token"],
  ["unsafe/env-indirect-ref-run.yml", 1, "token"],
  ["unsafe/folded-local-action.yml", 1, "token"],
  ["unsafe/folded-ref-run.yml", 1, "token"],
  ["unsafe/merge-ref-run.yml", 1, "token"],
  ["unsafe/fork-repo-run.yml", 1, "token"],
  ["unsafe/head-sha-run.yml", 1, "token"],
  ["unsafe/issue-comment-pull-ref-run.yml", 1, "token"],
  ["unsafe/local-action-run.yml", 1, "token"],
  ["unsafe/quoted-run.yml", 1, "token"],
  ["unsafe/workflow-run-head-run.yml", 1, "token"],
];
for (const [name, code, _encoding] of cases)
  test(name, () => {
    const args = [fixture(name)];
    const env: Record<string, string> = {};
    const run = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "check-pr-target-safety.ts"),
        ...args,
      ],
      { env: { ...process.env, ...env } },
    );
    expectSpawnExit(run, code);
  });
