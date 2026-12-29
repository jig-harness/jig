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

/** Whether a trusted, parsed ledger is stopped on a human-in-the-loop park with a thread item. */
export function driveIsParkedOnThread(
  parsed: ParsedLedger | null | undefined,
): boolean {
  return (
    parsed?.kind === "ledger" &&
    parsed.ledger.driver.state === "stopped" &&
    parsed.ledger.driver.exit === DRIVE_EXIT.HITL_PARKED &&
    parsed.ledger.parked.some((item) => item.kind === "thread")
  );
}
