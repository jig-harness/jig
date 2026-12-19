/** A drive ledger rendered into the comment body a fake forge serves. */
import { type Ledger, renderLedger } from "../scripts/lib/state/ledger.ts";

export function ledgerBody(ledger: Ledger): string {
  const r = renderLedger(ledger);
  if ("error" in r) throw new Error(r.error);
  return r.body;
}
