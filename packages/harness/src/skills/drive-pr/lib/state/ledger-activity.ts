export const LEDGER_MARKER = "<!-- drive-pr-ledger -->";
export const LEDGER_DATA = "drive-pr-ledger-data";
export const LEDGER_DATA_OPEN = `<!-- ${LEDGER_DATA}`;

/** Does this comment open with the marker (a quotation mid-body does not)? */
export function opensWith(body: string, marker: string): boolean {
  return body.replaceAll("\r", "").trimStart().startsWith(marker);
}
