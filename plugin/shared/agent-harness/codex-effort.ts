/**
 * How a Codex launch names its reasoning effort. Codex 0.180.0 added
 * `--effort <LEVEL>` to `codex exec` (and `codex exec resume`) and warns on
 * the older `-c model_reasoning_effort=…` at each use; 0.159.0 to 0.179.0
 * refuse `--effort`, and the interactive `codex` takes none on 0.180.0. So a
 * headless launch whose Codex version is known to be 0.180.0 or later takes
 * the flag, and every other launch keeps the override its version accepts
 * (#4915).
 */

/** The first Codex release whose `codex exec` takes `--effort`. */
export const CODEX_EFFORT_FLAG_SINCE: readonly [number, number, number] = [
  0, 180, 0,
];

/**
 * Whether the Codex `version` (`0.180.0`, or `codex --version`'s
 * `codex-cli 0.180.0`, with or without SemVer build metadata such as
 * `+build.1`) takes `codex exec --effort`; `false` for a version that is not
 * known, cannot be read, or is a pre-release of 0.180.0.
 */
export function codexExecTakesEffort(
  version: string | null | undefined,
): boolean {
  const found =
    /(?:^|\s)v?(\d+)\.(\d+)\.(\d+)(-[^\s+]+)?(?:\+\S+)?(?:\s|$)/.exec(
      version?.trim() ?? "",
    );
  if (found === null) return false;
  const parts = [found[1], found[2], found[3]].map(Number);
  for (let i = 0; i < 3; i++) {
    const have = parts[i] as number;
    const need = CODEX_EFFORT_FLAG_SINCE[i] as number;
    if (have !== need) return have > need;
  }
  return found[4] === undefined;
}

/** The `-c` override every supported Codex accepts, and the interactive client's only spelling. */
export function codexEffortOverride(effort: string): string[] {
  return ["-c", `model_reasoning_effort="${effort}"`];
}

/** The words of a headless Codex launch (`codex exec`) at `effort` on Codex `version`. */
export function codexExecEffort(
  effort: string,
  version: string | null | undefined,
): string[] {
  return codexExecTakesEffort(version)
    ? ["--effort", effort]
    : codexEffortOverride(effort);
}
