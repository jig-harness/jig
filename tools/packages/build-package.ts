// Scope: building one stand-in package into a self-contained artifact: the
// bundle of `src/main.ts` with the protocol inlined, and a manifest that
// has no scripts and no dependencies. The output holds no timestamps and no
// absolute paths, so the same inputs give the same bytes in any directory.
import { mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { artifactDigest } from "./evidence.ts";

/** A bundle that did not build. */
export class BuildError extends Error {
  override name = "BuildError";
}

/** The files a build wrote, and their combined digest. */
export interface BuildResult {
  files: string[];
  digest: string;
}

/**
 * Build `<root>/<dir>` into its `dist/`. Bundles from the repository root, so
 * the comment Bun writes above each module is a path inside the repository.
 */
export async function buildPackage(
  root: string,
  dir: string,
): Promise<BuildResult> {
  const out = join(root, dir, "dist");
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const result = await Bun.build({
    entrypoints: [join(root, dir, "src", "main.ts")],
    outdir: out,
    root,
    target: "bun",
    format: "esm",
    minify: false,
    sourcemap: "none",
    packages: "bundle",
    naming: "[name].js",
    // The bundle must not read build-time variables from the environment.
    env: "disable",
  });
  if (!result.success)
    throw new BuildError(
      `${dir}: the bundle failed: ${result.logs.map(String).join("; ")}`,
    );
  const source: unknown = JSON.parse(
    readFileSync(join(root, dir, "package.json"), "utf8"),
  );
  const { name, version } = source as { name: string; version: string };
  writeFileSync(
    join(out, "package.json"),
    `${JSON.stringify({ name, version, type: "module", main: "main.js" }, null, 2)}\n`,
  );
  return { files: ["main.js", "package.json"], digest: artifactDigest(out) };
}
