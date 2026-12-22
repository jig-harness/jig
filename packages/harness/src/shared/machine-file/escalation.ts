/**
 * Whether an account takes the repair re-drives of a mixed fleet
 * (`accounts[].escalate_repairs`).
 *
 * A conflict re-drive (the drive stopped on a merge conflict) and a re-drive
 * of a spent CI-repair budget are repairs: slow or bounded accounts burn
 * their wall-clock budgets on them. An account with `escalate_repairs: true`
 * (the default for a `kind: provider` account) hands them to an account
 * with `escalate_repairs: false` (the default for a subscription account)
 * whenever one could take them; with none that could, it takes them itself,
 * so a pull request never strands.
 */
import type { Outcome } from "../../../../../plugin/shared/outcome.ts";
import { failed, ok } from "../../../../../plugin/shared/outcome.ts";

/** An account's `escalate_repairs`: absent or `null` (the account kind's default), else a boolean. */
export function accountEscalation(
  value: unknown,
  where: string,
): Outcome<boolean | undefined, "invalid"> {
  if (value === undefined || value === null) return ok(undefined);
  return typeof value === "boolean"
    ? ok(value)
    : failed("invalid", `${where} must be true or false`);
}
