/**
 * Which separate-suite ignore patterns a narrowed CI test leg keeps. The
 * change-area resolution (scripts/area-validation.ts) can list a few reached
 * test files of a `validation.narrowReach` suite in a leg's test paths instead
 * of starting the suite's own job; the gate set (scripts/gates.ts) skips the
 * separate suites in that leg, so it must lift the suite's ignore for those
 * files to run. This is test-selection code: the `ci-selection` change area
 * runs the whole suite for an edit to it.
 */

/**
 * Whether two repository-relative directories overlap: one holds the other.
 * A listed directory overlapping a narrowable suite keeps the suite's ignore
 * here, so the change-area resolution never narrows a suite into a leg whose
 * directories overlap it: both sides share this rule.
 */
export function dirsOverlap(a: string, b: string): boolean {
  return a.startsWith(b) || b.startsWith(a);
}

/**
 * Drop a narrowable suite's ignore pattern from `skipped` when `part`
 * explicitly names a test file inside the suite and no directory in `part`
 * overlaps it: a listed directory above the suite would pull in the whole
 * suite, and one inside it every test below it. Never drops a pattern outside
 * `narrowable` (a separate suite without `narrowReach`, or a POSIX-only
 * suite).
 */
export function effectiveSkipped(
  skipped: string[],
  narrowable: string[],
  part: string[],
): string[] {
  if (!skipped.length || !narrowable.length || !part.length) return skipped;
  const paths = part
    .filter((arg) => arg.startsWith("./"))
    .map((arg) => arg.slice(2));
  const dirs = paths.filter((path) => path.endsWith("/"));
  const files = paths.filter((path) => !path.endsWith("/"));
  if (!files.length) return skipped;
  const narrowableSet = new Set(narrowable);
  return skipped.filter((pattern) => {
    if (!narrowableSet.has(pattern)) return true;
    const glob = new Bun.Glob(pattern);
    if (!files.some((file) => glob.match(file))) return true;
    const suiteDir = pattern.replace(/\*\*$/, "");
    return dirs.some((dir) => dirsOverlap(dir, suiteDir));
  });
}
