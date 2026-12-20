// Scope: the formatter the protocol package's generate step writes its outputs
// through, shared with the contract check so the check holds the files on disk
// to the same text the generator writes.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** The formatter refused a generated file. */
class FormatError extends Error {
  override name = "FormatError";
}

/**
 * The formatter's executable, resolved from the installed dependency the way
 * the package's own imports are, so it does not depend on where the package
 * sits relative to the repository root.
 */
function biomeBin(packageRoot: string): string {
  const manifest = Bun.resolveSync("@biomejs/biome/package.json", packageRoot);
  return join(dirname(manifest), "bin", "biome");
}

/** Biome skips a file over its size limit with a warning, so the limit is lifted. */
const MAX_FILE_BYTES = 1 << 30;

/**
 * Every output as the repository's formatter writes it, in input order, so the
 * format gate holds the generated TypeScript and JSON to the same rules as the
 * rest of the tree without an exclusion. Other files are left as generated.
 * One formatter process handles all of them, because starting a process costs
 * far more than formatting a file.
 */
export async function formatted(
  packageRoot: string,
  outputs: Iterable<readonly [string, string]>,
): Promise<Map<string, string>> {
  const all = [...outputs];
  const toFormat = all.filter(([name]) => /\.(ts|json)$/.test(name));
  const result = new Map(all);
  if (toFormat.length === 0) return result;
  const dir = mkdtempSync(join(tmpdir(), "jig-protocol-format-"));
  // Laid out flat, so no directory the configuration excludes skips a file.
  const staged = (i: number, name: string) =>
    join(dir, `${i}-${name.replaceAll("/", "-")}`);
  try {
    for (const [i, [name, text]] of toFormat.entries())
      writeFileSync(staged(i, name), text);
    const run = Bun.spawn(
      [
        process.execPath,
        biomeBin(packageRoot),
        "format",
        "--write",
        `--files-max-size=${MAX_FILE_BYTES}`,
        dir,
      ],
      {
        cwd: packageRoot,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 30_000,
      },
    );
    const [, err, code] = await Promise.all([
      new Response(run.stdout).text(),
      new Response(run.stderr).text(),
      run.exited,
    ]);
    if (code !== 0)
      throw new FormatError(
        `the formatter failed on generated output: ${err.trim()}`,
      );
    for (const [i, [name]] of toFormat.entries())
      result.set(name, readFileSync(staged(i, name), "utf8"));
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
