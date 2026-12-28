// Scope: read the issue and operator-refusal files of a follow-up item plan.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { failFrom } from "../../../../../../plugin/shared/cli.ts";
import {
  attempt,
  type Outcome,
} from "../../../../../../plugin/shared/outcome.ts";
import { issueOf, operatorRefusalOf } from "./item-status.ts";

function unwrap<T>(result: Outcome<T>): T {
  return result.ok
    ? result.value
    : failFrom(result.failure, 2, `followup: ${result.failure.reason}`);
}

export function itemArguments(
  args: string[],
  usage: (message: string) => never,
) {
  const { values, positionals } = parseArgs({
    args,
    options: {
      pr: { type: "string" },
      "operator-refusal": { type: "string", multiple: true },
      "park-in-review": { type: "string", multiple: true },
    },
    allowPositionals: true,
    strict: true,
  });
  if (positionals.length === 0)
    usage(
      "item takes the get_issue.ts JSON file of every item the merge closes",
    );
  const readFile = (path: string): unknown =>
    unwrap(
      attempt("unreadable", `${path} is not readable JSON`, () =>
        JSON.parse(readFileSync(path, "utf8")),
      ),
    );
  const issues = positionals.map((path) =>
    unwrap(issueOf(readFile(path), path)),
  );
  const refusals = (values["operator-refusal"] ?? []).map((path) =>
    unwrap(operatorRefusalOf(readFile(path), path)),
  );
  return {
    pr: values.pr,
    issues,
    refusals,
    parkedInReview: values["park-in-review"],
  };
}
