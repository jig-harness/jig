// Scope: the harness's bundle as one executable. What stands here decides the
// program's bytes, so it is an input of `jig` (../release/inputs.ts) and
// holds nothing else.
/** A release that cannot be made from what was given. */
export class ReleaseError extends Error {
  override name = "ReleaseError";
}

/**
 * Compiles `<dist>/main.js` into one executable at `out`, for this machine or
 * for `platform`, such as `darwin-arm64`. The name of `out` is written into
 * the program, so one program keeps one name. The executable
 * reads no `.env` and no `bunfig.toml` from the directory it is started in,
 * so a checkout cannot change what it runs.
 */
export function compileHarness(
  dist: string,
  out: string,
  platform?: string,
): void {
  const run = Bun.spawnSync(
    [
      process.execPath,
      "build",
      "--compile",
      // Avoid parsing the whole skill bundle during the bounded handshake.
      "--bytecode",
      "--format=esm",
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-bunfig",
      ...(platform === undefined ? [] : [`--target=bun-${platform}`]),
      // Named from its own folder, as the path is written into the program.
      "main.js",
      "--outfile",
      out,
    ],
    { cwd: dist, stdout: "pipe", stderr: "pipe" },
  );
  if (run.exitCode !== 0)
    throw new ReleaseError(
      `the harness did not compile: ${run.stderr.toString().trim()}`,
    );
}
