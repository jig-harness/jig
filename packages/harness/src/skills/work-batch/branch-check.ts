#!/usr/bin/env bun
/**
 * Check a working branch the harness created before a batch keeps it:
 * whether the issue key the branch names is one of the batch's `Closes` rows.
 *
 * A tracker integration closes every issue key in a pull request's branch
 * name when the pull request merges, so keeping a branch named after another
 * issue (the epic the workspace was opened from, for example) closes that
 * issue silently. Refusing it keeps the branch's key out of the merge; the
 * skill then switches to the name `do-item pr-plan branch` prints, or stops
 * and says why.
 *
 * Usage:
 *     branch-check.ts --branch <name> --closes K1,K2 [--json]
 *
 * Exit codes: 0 the branch may be kept; 3 the batch must refuse to keep it;
 * 2 usage; 1 configuration or tracker-key error.
 */

import { formatJson } from "../../../../../plugin/shared/json-out.ts";
import { runMain } from "../../../../../plugin/shared/cli.ts";
import { readOverlay } from "../../../../../plugin/shared/consumer.ts";
import { parseArgs } from "../../../../../plugin/shared/pickup/cli.ts";
import { issueKeysOrNull } from "../../../../../plugin/shared/tracker/keys.ts";
import { branchPattern } from "../../shared/pickup/dispatch-section.ts";
import { checkHarnessBranch } from "./lib/branch-check.ts";
import { WorkBatchConfigError } from "./lib/errors.ts";

const USAGE =
  "usage: branch-check.ts --branch <name> --closes K1,K2 [--json]\n" +
  "\n" +
  "  --branch <name>  the branch the harness created, which the batch would keep\n" +
  "  --closes K1,K2   the issue keys of the batch's Closes rows";

/** Print whether the branch may be kept; exit 3 when its key is not a row. */
export async function main(argv: string[]): Promise<number> {
  const parsed = parseArgs(argv, {
    flags: ["json"],
    values: ["branch", "closes"],
    usage: USAGE,
    noPositional: true,
  });
  if (!parsed.ok) {
    console.error(parsed.message);
    return 2;
  }
  const { flags, values } = parsed.args;
  const branch = values.get("branch")?.trim() ?? "";
  if (branch === "") {
    console.error(`--branch names no branch\n${USAGE}`);
    return 2;
  }
  const closes = (values.get("closes") ?? "")
    .split(",")
    .map((k) => k.trim())
    .filter((k) => k !== "");
  if (closes.length === 0) {
    console.error(`--closes names no issue key\n${USAGE}`);
    return 2;
  }
  try {
    const keys = issueKeysOrNull();
    if (keys === null)
      throw new WorkBatchConfigError(
        "the tracker's issue keys cannot be read from issue_tracker on the default branch",
      );
    const result = checkHarnessBranch(
      branch,
      closes,
      keys,
      branchPattern(readOverlay()),
    );
    if (flags.has("json")) console.log(formatJson(result));
    else console.log(`${result.keep ? "keep" : "refuse"}: ${result.reason}`);
    return result.keep ? 0 : 3;
  } catch (err) {
    console.error(
      `work-batch branch-check: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 1;
  }
}

if (import.meta.main) runMain("work-batch", () => main(process.argv.slice(2)));
