// Scope: the formatter the protocol package's generate step writes its outputs
// through, shared with the contract check so the check holds the files on disk
// to the same text the generator writes.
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

/**
 * The text as the repository's formatter writes it, so the format gate holds
 * the generated TypeScript and JSON to the same rules as the rest of the tree
 * without an exclusion. Other files are left as generated.
 */
export async function formatted(
  packageRoot: string,
  name: string,
  text: string,
): Promise<string> {
  if (!/\.(ts|json)$/.test(name)) return text;
  const run = Bun.spawn(
    [
      process.execPath,
      biomeBin(packageRoot),
      "format",
      `--stdin-file-path=packages/protocol/generated/${name}`,
    ],
    {
      cwd: packageRoot,
      stdin: Buffer.from(text),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
    },
  );
  const [out, err, code] = await Promise.all([
    new Response(run.stdout).text(),
    new Response(run.stderr).text(),
    run.exited,
  ]);
  if (code !== 0)
    throw new FormatError(
      `the formatter failed on generated/${name}: ${err.trim()}`,
    );
  return out;
}
