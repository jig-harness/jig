/**
 * Starting this program's own executable as Bun. From a checkout or the plugin
 * `process.execPath` is Bun. In a compiled program (the standalone harness) it
 * is the program itself, which behaves as Bun only for a child whose
 * environment sets `BUN_BE_BUN=1`.
 */
import { tmpdir } from "node:os";
import { resolve } from "node:path";

/** The variable that makes a compiled Bun program behave as `bun`. */
const BE_BUN = "BUN_BE_BUN";

/** Whether this code runs inside a compiled program, whose sources are inside it. */
export const runningCompiled = (): boolean =>
  import.meta.dir.startsWith("/$bunfs/") ||
  import.meta.dir.startsWith("B:/~BUN");

/**
 * `env` for a child started as Bun from `process.execPath`: with `BUN_BE_BUN=1`
 * in a compiled program, unchanged otherwise.
 */
export function bunChildEnv(
  env: Record<string, string | undefined> = process.env,
  compiled: boolean = runningCompiled(),
): Record<string, string | undefined> {
  return compiled ? { ...env, [BE_BUN]: "1" } : { ...env };
}

/**
 * How an inline probe starts: the empty configuration in `dir` and `dir`
 * itself, or, in a compiled program whose sources are not on disk, an empty
 * configuration (`/dev/null`) and the temporary directory.
 */
export function probeStart(dir: string): { flags: string[]; cwd: string } {
  const compiled = runningCompiled();
  const config = compiled ? "/dev/null" : resolve(dir, "probe-bunfig.toml");
  return {
    flags: ["--no-env-file", `--config=${config}`],
    cwd: compiled ? tmpdir() : dir,
  };
}
