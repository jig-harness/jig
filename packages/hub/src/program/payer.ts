// Scope: who pays for this Hub's work and who may stand in, as the
// configuration file writes them.
import { isAccountBudgetName } from "@jig/protocol/contract";
import type { LogEventRegistry, LogInput } from "../core/log-record.ts";
import type { RecoveredHubStorage } from "../storage/index.ts";
import type { PayingAccounts } from "../storage/launch-payer.ts";
import { contractId, exact, fail, list } from "./fields.ts";

function accountName(value: unknown): string {
  return isAccountBudgetName(value) ? value : fail("Invalid payer account");
}

function onePayer(value: unknown) {
  exact(value, ["name", "accounts"]);
  return {
    name: contractId(value.name, "payer name"),
    accounts: list(
      value.accounts,
      "payer accounts",
      64,
      accountName,
      (account) => account,
    ),
  };
}

/** Whose accounts may pay, or undefined when the file sets no payer. */
export function readPayer(value: unknown): PayingAccounts | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object") return fail("Invalid payer");
  const { standIns, ...own } = value as Record<string, unknown>;
  const payers = [
    onePayer(own),
    ...(standIns === undefined
      ? []
      : list(standIns, "payer standIns", 64, onePayer, ({ name }) => name)),
  ];
  if (new Set(payers.map(({ name }) => name)).size !== payers.length)
    return fail("Repeated payer name");
  const accounts = payers.flatMap((payer) => payer.accounts);
  if (new Set(accounts).size !== accounts.length)
    return fail("An account has two payers");
  const [payer, ...others] = payers;
  return {
    own: new Set(payer?.accounts),
    standIns: new Set(others.flatMap((other) => other.accounts)),
  };
}

export const PAYER_LOG_EVENTS = {
  "hub.payer-account-unknown": {
    /** Left out when the name has a space. */
    account: "identifier",
    /** Its place among all accounts of the setting, from 1. */
    entry: "finite",
  },
} as const satisfies LogEventRegistry;

/** Name each account of the setting that no machine reports, most likely a
 * mistyped one. A Hub that no machine told of any account can't know. */
export function warnOfUnknownPayers(
  paying: PayingAccounts | undefined,
  storage: Pick<RecoveredHubStorage, "accountReports">,
  nowMs: number,
  log: (input: LogInput) => void,
): void {
  if (!paying) return;
  const known = new Set(
    storage
      .accountReports(nowMs)
      .flatMap(({ accounts }) => accounts.map(({ name }) => name)),
  );
  if (!known.size) return;
  for (const [index, account] of [...paying.own, ...paying.standIns].entries())
    if (!known.has(account))
      log({
        level: "warn",
        event: "hub.payer-account-unknown",
        fields: { account, entry: index + 1 },
      });
}
