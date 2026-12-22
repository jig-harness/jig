/** Count added and removed non-test lines without a shell pipeline. */
import { defaultGitRunner } from "../../../../../plugin/shared/change-areas/resolve.ts";

function changedLineCount(numstat: string): number {
  let total = 0;
  for (const [, added, removed] of numstat.matchAll(/^(\d+)\t(\d+)\t/gm))
    total += Number(added) + Number(removed);
  return total;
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
    const counts = defaultGitRunner([
      "diff",
      "--numstat",
      `${base}...HEAD`,
      "--",
      ...patterns,
    ]);
    if (/^-\t-\t/m.test(counts)) {
      console.error(
        "Changed line count unavailable: binary changes require review.",
      );
      return 1;
    }
    console.log(changedLineCount(counts));
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}
