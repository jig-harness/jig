/** The ledger shape this version reads and writes: the envelope's `v`, and `ledgerVersion` beside it. */
import { isGithubLogin } from "../../../../../../../plugin/shared/forge-logins.ts";

export const LEDGER_VERSION = 4;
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
    version === 3 ||
    version === LEDGER_VERSION
  );
}

/** The version that can represent every recipient the ledger carries. */
export function writtenVersion(ledger: {
  ledgerVersion: number;
  parked: readonly { person?: string | null }[];
  driver: { personStop?: unknown };
}): number {
  const hasManagedRecipient = ledger.parked.some(
    (park) => park.person?.includes("_") === true,
  );
  const hasLegacyRecipient = ledger.parked.some(
    (park) =>
      park.person !== undefined &&
      park.person !== null &&
      isGithubLogin(park.person, { bot: true, legacy: true }) &&
      !isGithubLogin(park.person, { bot: true }),
  );
  // Version 3 carries both historical legacy recipients and managed users.
  // Version 2 remains safe only when no managed recipient is present.
  if (hasManagedRecipient && hasLegacyRecipient) return 3;
  if (hasLegacyRecipient) return OPERATOR_STOP_LEDGER_VERSION;
  // Version 3 already accepts the strict managed grammar. Keep that version
  // when mirroring an existing v3 ledger so an ordinary rewrite does not
  // require every older reader to understand v4.
  if (hasManagedRecipient)
    return ledger.ledgerVersion === 3 ? 3 : LEDGER_VERSION;
  if (ledger.driver.personStop === undefined) return ledger.ledgerVersion;
  return Math.max(ledger.ledgerVersion, OPERATOR_STOP_LEDGER_VERSION);
}
