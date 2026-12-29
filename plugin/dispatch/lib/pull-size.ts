/** A listed pull request's size as the forge counts it: plain fields of the listing the tick makes anyway. */
import type { ListedPr } from "./forge.ts";

/** The fields a listing asks for, each a number of the pull request itself. */
export const SIZE_FIELDS = ["additions", "deletions", "changedFiles"] as const;

/** The counts a listed pull request carries; one the forge did not give is left out, never read as zero. */
export function sizeOf(
  node: Record<string, unknown>,
): Pick<ListedPr, (typeof SIZE_FIELDS)[number]> {
  return Object.fromEntries(
    SIZE_FIELDS.flatMap((field) => {
      const count = node[field];
      return typeof count === "number" &&
        Number.isSafeInteger(count) &&
        count >= 0
        ? [[field, count]]
        : [];
    }),
  );
}
