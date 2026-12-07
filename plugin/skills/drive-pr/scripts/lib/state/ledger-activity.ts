import { dropped } from "../../../../../shared/dropped.ts";
import { isRecord } from "../../../../../shared/guards.ts";
import { markerText } from "../../../../../shared/records/envelope.ts";
import { DRIVE_EXIT } from "../status/terminal-states.ts";
import type { ParsedLedger } from "./ledger.ts";

export const LEDGER_MARKER = "<!-- drive-pr-ledger -->";
export const LEDGER_DATA = "drive-pr-ledger-data";
export const LEDGER_DATA_OPEN = `<!-- ${LEDGER_DATA}`;

/** Does this comment open with the marker (a quotation mid-body does not)? */
export function opensWith(body: string, marker: string): boolean {
  return body.replaceAll("\r", "").trimStart().startsWith(marker);
}

function activeDriver(driver: Record<string, unknown>): boolean {
  return (
    driver.state === "running" ||
    driver.exit === DRIVE_EXIT.SINGLE_INSTANCE_LOCK ||
    driver.exit === DRIVE_EXIT.DRIVE_HELD_BY_OTHER_WORKTREE
  );
}

/** Whether a trusted, parsed ledger represents a running or held drive. */
export function driveMayBeActive(
  parsed: ParsedLedger | null | undefined,
): boolean {
  return parsed?.kind === "ledger" && activeDriver(parsed.ledger.driver);
}

/** Check the activity fields without loading the host's ledger reader or accepting the ledger as authoritative. */
export function ledgerBodyMayBeActive(body: string): boolean {
  if (!opensWith(body, LEDGER_MARKER)) return false;
  const raw = markerText(body, LEDGER_DATA);
  if (!raw.ok) return false;
  try {
    const data: unknown = JSON.parse(raw.value);
    return isRecord(data) && isRecord(data.driver) && activeDriver(data.driver);
  } catch (error) {
    // Invalid JSON cannot carry a readable drive ledger, so the default holds.
    dropped(
      error,
      "the ledger data is not readable JSON, so it names no drive",
    );
    return false;
  }
}
