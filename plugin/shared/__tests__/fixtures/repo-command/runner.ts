/**
 * Runs the repository-command runner in its own process, so a test sets
 * variables in that process's environment and never in the test runner's.
 *
 * Usage:
 *   bun runner.ts run <cwd> <timeout-sec> <command>
 *   bun runner.ts setting <root> <section> <field>
 *   bun runner.ts settings <root> <section> <field>,<field>...
 *   bun runner.ts tree <root> <commit>
 *   bun runner.ts treewait <root> <commit>   (prints the copy's directory, then waits)
 * `setting` and `settings` read at the base `RUNNER_BASE` names, when set,
 * for an item with the labels `RUNNER_LABELS` lists (comma-separated), when
 * set, where the forge reviews the branches `RUNNER_REVIEWED` lists
 * (comma-separated; `fail` cannot say; unset, no guard). Prints the result
 * as JSON.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { failed, ok } from "../../../outcome.ts";
import {
  type MergeTarget,
  policySettings,
  runRepoCommand,
  withPolicyTree,
} from "../../../repo-command.ts";

const [mode, a, b, c] = process.argv.slice(2);
const labels = process.env.RUNNER_LABELS;
const reviewed = process.env.RUNNER_REVIEWED;
const target: MergeTarget = {
  ...(reviewed === undefined
    ? {}
    : {
        reviewed: async (branch: string) =>
          reviewed === "fail"
            ? failed("unreadable", "the forge did not answer")
            : ok(reviewed.split(",").includes(branch)),
      }),
  ...(process.env.RUNNER_BASE === undefined
    ? {}
    : { base: process.env.RUNNER_BASE }),
  ...(labels === undefined
    ? {}
    : {
        itemLabels: async () => {
          console.error("item labels asked");
          return ok(labels === "" ? [] : labels.split(","));
        },
      }),
};
if (mode === "run")
  console.log(
    JSON.stringify(
      await runRepoCommand({
        cwd: a ?? ".",
        timeoutSec: Number(b),
        command: c ?? "",
        stdin: "input",
        name: "the command",
      }),
    ),
  );
else if (mode === "tree") {
  let dir = "";
  const out = await withPolicyTree(a ?? ".", b ?? "", async (tree) => {
    dir = tree;
    return {
      files: readdirSync(tree).sort(),
      note: readFileSync(join(tree, "note.txt"), "utf8"),
    };
  });
  console.log(
    JSON.stringify({ out, dir, removed: dir !== "" && !existsSync(dir) }),
  );
} else if (mode === "treewait")
  await withPolicyTree(a ?? ".", b ?? "", async (tree) => {
    console.log(tree);
    await new Promise((resolve) => setTimeout(resolve, 60_000));
  });
else if (mode === "settings")
  console.log(
    JSON.stringify(
      await policySettings(
        a ?? ".",
        b ?? "",
        (c ?? "").split(","),
        target,
      ),
    ),
  );
else
  console.log(
    JSON.stringify(
      await policySettings(a ?? ".", b ?? "", [c ?? ""], target).then(
        (read) => (read.ok ? ok(read.value[c ?? ""]) : read),
      ),
    ),
  );
