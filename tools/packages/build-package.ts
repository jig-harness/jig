// Scope: building one workspace package into a self-contained artifact: the
// bundle of `src/main.ts` with the protocol inlined, and a manifest that
// has no scripts and no dependencies. The output holds no timestamps and no
// absolute paths, so the same inputs give the same bytes in any directory.
import {
  chmodSync,
  copyFileSync,
  realpathSync,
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

const staticFiles = [
  "favicon.svg",
  "license.third-party.txt",
  "manrope.ttf",
  "relay.html",
];

/**
 * The files the Hub serves beside the app's bundle. The page is served one
 * stylesheet, so each part it imports takes the place of its import.
 */
function servedFiles(src: string) {
  const inputs = [...staticFiles, "styles.css"].map((file) => join(src, file));
  const styles = readFileSync(join(src, "styles.css"), "utf8").replace(
    /^@import "\.\/([\w-]+\.css)";$/gm,
    (_, file: string) => {
      inputs.push(join(src, file));
      return readFileSync(join(src, file), "utf8");
    },
  );
  return {
    inputs,
    write(out: string) {
      for (const file of staticFiles)
        copyFileSync(join(src, file), join(out, file));
      writeFileSync(join(out, "styles.css"), styles);
    },
  };
}

/** Installed files by package, including the assets served by the Hub. */
export function artifactFiles(dir: string): string[] {
  return dir === "packages/app"
    ? [
        "favicon.svg",
        "license.third-party.txt",
        "main.js",
        "manrope.ttf",
        "package.json",
        "relay.html",
        "relay.js",
        "styles.css",
      ]
    : ["main.js", "package.json"];
}

/** Map declared command names to the bundled executable. */
function binCommands(dir: string, bin: Record<string, string> | undefined) {
  return Object.entries(bin ?? {}).map(([command, entry]) => {
    if (entry !== "./src/main.ts")
      throw new BuildError(
        `${dir}: the ${command} executable does not use the packaged entry point`,
      );
    return [command, "./main.js"];
  });
}

/** Write the dependency-free manifest and its command mapping. */
function writeManifest(root: string, dir: string, out: string) {
  const source: unknown = JSON.parse(
    readFileSync(join(root, dir, "package.json"), "utf8"),
  );
  const { name, version, bin } = source as {
    name: string;
    version: string;
    bin?: Record<string, string>;
  };
  const commands = binCommands(dir, bin);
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
  const app = dir === "packages/app";
  const beside = app ? servedFiles(join(root, dir, "src")) : undefined;
  const inputs = (beside?.inputs ?? []).map((file) => realpathSync(file));
  for (const entry of app ? ["main", "relay"] : ["main"]) {
    const result = await Bun.build({
      entrypoints: [join(root, dir, "src", `${entry}.ts`)],
      outdir: out,
      root,
      target: entry === "relay" ? "browser" : "bun",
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
    if (!result.metafile) {
      rmSync(out, { recursive: true, force: true });
      throw new UndeclaredInputError(
        `${dir}: the bundler gave no list of inputs`,
      );
    }
    inputs.push(...Object.keys(result.metafile.inputs));
  }
  const outside = outsideInputs(
    rootRelative(root, inputs),
    allowed,
    npmAllowed(root, packages, self?.name ?? ""),
    observedInput(root, packages, allowed),
  );
  if (outside.length) {
    rmSync(out, { recursive: true, force: true });
    throw new UndeclaredInputError(
      `${dir}: ${outsideProblem("the bundle", outside, allowed).join(" ")}`,
    );
  }
  beside?.write(out);
  writeManifest(root, dir, out);
  return { files: artifactFiles(dir), digest: artifactDigest(out) };
}
