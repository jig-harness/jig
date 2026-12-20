/** Count added and removed non-test lines without a shell pipeline. */
import { defaultGitRunner } from "../../../../../plugin/shared/change-areas/resolve.ts";

function changedLineCount(diff: string): number {
  return diff
    .split("\n")
    .filter((line) => /^[+-]/.test(line) && !/^(\+\+\+|---)/.test(line)).length;
}

export function main([base, ...excludes]: string[]): number {
  if (!base || base.startsWith("-")) {
    console.error(
      "Usage: jig skill do-item changed-lines <base-ref> [excluded git pathspec ...]",
    );
    return 2;
  }
  try {
    const patterns = excludes.length
      ? excludes
      : [
          ":!*.test.ts",
          ":!*.spec.ts",
          ":!*.test.tsx",
          ":!*.spec.tsx",
          ":!**/__tests__/**",
        ];
    console.log(
      changedLineCount(
        defaultGitRunner(["diff", `${base}...HEAD`, "--", ...patterns]),
      ),
    );
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
