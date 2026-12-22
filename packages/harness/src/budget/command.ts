/**
 * Optique command definition for `jig budget`. Kept separate from
 * `component.ts` so `jig --help`, `jig budget --help`, and shell completion
 * parse without loading the cost ledger or machine configuration readers.
 */
import {
  command,
  type InferValue,
  message,
  object,
  option,
  optional,
  string,
} from "../../../../plugin/shared/vendor/optique.mjs";

export const budgetCommand = command(
  "budget",
  object({
    hours: optional(
      option("--hours", string({ metavar: "HOURS" }), {
        description: message`Hours of totals to show, from 1 to 168; default 24. Hour buckets that overlap the interval are included.`,
      }),
    ),
    json: option("--json", {
      description: message`Print balances and operation, caller and repository totals as JSON.`,
    }),
  }),
  {
    brief: message`Show what outside calls spent, by operation, caller and repository, and each provider account's day against its cap.`,
  },
);

export type BudgetArguments = InferValue<typeof budgetCommand>;
