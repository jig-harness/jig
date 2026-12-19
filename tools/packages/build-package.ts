// Scope: building one stand-in package into a self-contained artifact: the
// bundle of `src/main.ts` with the protocol inlined, and a manifest that
// has no scripts and no dependencies. The output holds no timestamps and no
// absolute paths, so the same inputs give the same bytes in any directory.
import {
  chmodSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { artifactDigest, listPackages, npmAllowed } from "./evidence.ts";
import {
  allowedDirs,
  observedInput,
  outsideInputs,
  outsideProblem,
  rootRelative,
} from "./inputs.ts";

/** A bundle that did not build. */
export class BuildError extends Error {
  override name = "BuildError";
}

/** The build's inputs: files outside the package and its declared dependencies. */
export class UndeclaredInputError extends BuildError {
  override name = "UndeclaredInputError";
}

/** The files a build wrote, and their combined digest. */
export interface BuildResult {
  files: string[];
  digest: string;
}

/**
 * Build `<root>/<dir>` into its `dist/`, or into `out` when a check needs its
 * own copy. Bundles from the repository root, so the comment Bun writes above
 * each module is a path inside the repository.
 */
export async function buildPackage(
  root: string,
  dir: string,
  out: string = join(root, dir, "dist"),
): Promise<BuildResult> {
  const packages = listPackages(root);
  const self = packages.find((p) => p.dir === dir);
  const allowed = self ? allowedDirs(packages, self.name) : undefined;
  if (!allowed)
    throw new BuildError(
      `${dir}: not a workspace package, or it depends on one that is missing`,
    );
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
    metafile: true,
    // Report a failed bundle through `success` and `logs`, not by throwing.
    throw: false,
  });
  if (!result.success)
    throw new BuildError(
      `${dir}: the bundle failed: ${result.logs.map(String).join("; ")}`,
    );
  const outside = outsideInputs(
    rootRelative(root, Object.keys(result.metafile?.inputs ?? {})),
    allowed,
    npmAllowed(root, packages, self?.name ?? ""),
    observedInput(root, packages, allowed),
  );
  if (outside.length || !result.metafile) {
    rmSync(out, { recursive: true, force: true });
    throw new UndeclaredInputError(
      `${dir}: ${
        result.metafile
          ? outsideProblem("the bundle", outside, allowed).join(" ")
          : "the bundler gave no list of inputs"
      }`,
    );
  }
  const source: unknown = JSON.parse(
    readFileSync(join(root, dir, "package.json"), "utf8"),
  );
  const { name, version, bin } = source as {
    name: string;
    version: string;
    bin?: Record<string, string>;
  };
  const commands = Object.entries(bin ?? {}).map(([command, entry]) => {
    if (entry !== "./src/main.ts")
      throw new BuildError(
        `${dir}: the ${command} executable does not use the packaged entry point`,
      );
    return [command, "./main.js"];
  });
  if (commands.length > 0) chmodSync(join(out, "main.js"), 0o755);
  writeFileSync(
    join(out, "package.json"),
    `${JSON.stringify(
      {
        name,
        version,
        type: "module",
        main: "main.js",
        ...(commands.length === 0 ? {} : { bin: Object.fromEntries(commands) }),
      },
      null,
      2,
    )}\n`,
  );
  return { files: ["main.js", "package.json"], digest: artifactDigest(out) };
}
