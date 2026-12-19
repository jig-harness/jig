/**
 * The protocol's coded failure catalog (design/hub-protocol/README.md §
 * Coded failure catalog): each error code and the HTTP status it travels
 * with. The skeleton answers only codes and statuses this table holds.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tableRows } from "../hub-freeze-checks.ts";
import { plain } from "./coverage.ts";
import { REFUSAL_STATUS } from "./skeleton.ts";

const README = "design/hub-protocol/README.md";

/** Status by code. */
export function failureCatalog(root: string): Map<string, number> {
  const text = readFileSync(join(root, README), "utf8");
  return new Map(
    tableRows(text, "Code").map((cells) => [
      plain(cells[0] ?? ""),
      Number(plain(cells[1] ?? "")),
    ]),
  );
}

/** Each refusal the skeleton makes itself that the catalog does not give with that status. */
export function refusalIssues(catalog: ReadonlyMap<string, number>): string[] {
  return Object.entries(REFUSAL_STATUS).flatMap(([code, status]) =>
    catalog.get(code) === status
      ? []
      : [
          `skeleton answers ${status} ${code}, but the coded failure catalog gives ${code} ${catalog.get(code) ?? "no"} status`,
        ],
  );
}
