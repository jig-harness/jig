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
import type { Outcome } from "../../shared/outcome.ts";
import { failed, ok } from "../../shared/outcome.ts";
import type { StaleCause } from "./types.ts";

/** What an account's entry says of repairs, and whether it is a provider account. */
export interface EscalatingAccount {
  escalateRepairs?: boolean | undefined;
  provider?: unknown;
}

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

/** Whether `account` hands repair re-drives on: its own setting, else the default of its kind (a provider account does, a subscription account does not). */
export function escalatesRepairs(account: EscalatingAccount): boolean {
  return account.escalateRepairs ?? account.provider !== undefined;
}

/** Whether a re-drive is a repair: a stop on a conflict, or a spent CI-repair budget. Any other stop and an ordinary review pass are not. */
export function isRepairRedrive(
  redrive:
    | Pick<StaleCause, "conflictStop" | "mechanicalStop">
    | null
    | undefined,
): boolean {
  return (
    redrive?.conflictStop === true || redrive?.mechanicalStop === "ci-repair"
  );
}

/** Why an account is passed over for a launch that goes to non-escalating accounts; `null` when it is not. */
export function escalationRefusal(
  account: EscalatingAccount,
  launch: { passOverEscalating?: boolean },
): string | null {
  return launch.passOverEscalating === true && escalatesRepairs(account)
    ? "escalates repairs to a non-escalating account"
    : null;
}
