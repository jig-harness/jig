/** The ledger shape this version reads and writes: the envelope's `v`, and `ledgerVersion` beside it. */
import { isGithubLogin } from "../../../../../shared/forge-logins.ts";

export const LEDGER_VERSION = 3;
/** What an ordinary ledger is written at, so hosts that predate the managed-user grammar still read it; a managed recipient raises it on render. */
export const OPERATOR_STOP_LEDGER_VERSION = 2;

/** A stored `ledgerVersion` newer than this version reads. */
export function isFutureVersion(version: unknown): version is number {
  return (
    typeof version === "number" &&
    Number.isInteger(version) &&
    version > LEDGER_VERSION
  );
}

/** Whether a stored `ledgerVersion` is one this version reads. */
export function isReadableVersion(version: unknown): boolean {
  return (
    version === 1 ||
    version === OPERATOR_STOP_LEDGER_VERSION ||
    version === LEDGER_VERSION
  );
}

/** The version that can represent every recipient the ledger carries. */
export function writtenVersion(ledger: {
  ledgerVersion: number;
  parked: readonly { person?: string | null }[];
  driver: { personStop?: unknown };
}): number {
  // Version 3 tightened the login grammar. A persisted legacy recipient
  // remains resumable, but it must travel in version 2 rather than making a
  // ledger whose declared version rejects its own parked payload.
  if (
    ledger.parked.some(
      (park) =>
        park.person !== undefined &&
        park.person !== null &&
        park.person.length <= 39 &&
        isGithubLogin(park.person, { bot: true, legacy: true }) &&
        !isGithubLogin(park.person, { bot: true }),
    )
  )
    return OPERATOR_STOP_LEDGER_VERSION;
  if (ledger.parked.some((park) => park.person?.includes("_") === true))
    return LEDGER_VERSION;
  if (ledger.driver.personStop === undefined) return ledger.ledgerVersion;
  return Math.max(ledger.ledgerVersion, OPERATOR_STOP_LEDGER_VERSION);
}
