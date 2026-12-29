// Scope: the one way Jig's tests lint workflow files and composite actions
// with arbitre, so every caller holds them to the same rules
// (.github/arbitre.yaml). `--no-ignores` leaves out the ignore comments of the
// files under lint: an exception is an argument of the caller's, where a
// review sees it, never a comment in the file it excuses.
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");

/** arbitre's program, or null when it is not installed; mise.toml pins it. */
export const arbitre = Bun.which("arbitre");

/** Lint `files`, excusing only findings whose message matches an `ignore`. */
export function lintWorkflows(
  files: readonly string[],
  ignore: readonly string[] = [],
) {
  return Bun.spawnSync(
    [
      arbitre ?? "arbitre",
      "--config-file",
      join(root, ".github/arbitre.yaml"),
      "--no-ignores",
      ...ignore.flatMap((pattern) => ["--ignore", pattern]),
      ...files,
    ],
    { cwd: root, stdout: "pipe", stderr: "pipe" },
  );
}
