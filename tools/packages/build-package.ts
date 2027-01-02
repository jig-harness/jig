// Scope: building one workspace package into a self-contained artifact: the
// bundle of `src/main.ts` with the protocol inlined, and a manifest that
// has no scripts and no dependencies. The output holds no timestamps and no
// absolute paths, so the same inputs give the same bytes in any directory. A
// build that is to be installed is given its identity, the version and commit
// it says; the builds of the checks have none, so they can be cached.
import type { BunPlugin } from "bun";
import { createHash } from "node:crypto";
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
import {
  type Build,
  versionOf,
} from "../../packages/protocol/src/build-identity.ts";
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

/** The files a build wrote and their combined digest, with the source files it took in. */
export interface BuildResult {
  files: string[];
  digest: string;
  inputs: string[];
}

const staticFiles = [
  "apple-touch-icon.png",
  "favicon.svg",
  "icon-192.png",
  "icon-512.png",
  "icon-maskable-512.png",
  "license.third-party.txt",
  "manifest.webmanifest",
  "manrope.ttf",
  "relay.html",
];

function relayIntegrity(out: string, file: string): string {
  const digest = createHash("sha256").update(readFileSync(join(out, file)));
  return `sha256-${digest.digest("base64")}`;
}

/** Pin network entry files and give the worker the exact public build to install. */
function relayShell(out: string): Record<string, string> {
  const assets = [...staticFiles, "styles.css", "relay.js"];
  const path = join(out, "relay.html");
  const html = readFileSync(path, "utf8").replace(
    /"(\.\/(relay\.js|styles\.css))"/g,
    (_, href: string, file: string) =>
      `"${href}" integrity="${relayIntegrity(out, file)}"`,
  );
  writeFileSync(path, html);
  const files = Object.fromEntries(
    assets.map((file) => [`/${file}`, relayIntegrity(out, file)]),
  );
  const digest = createHash("sha256")
    .update(JSON.stringify(files))
    .digest("hex");
  const build = `jig-relay-${digest.slice(0, 24)}`;
  writeFileSync(
    path,
    html.replace("<html ", `<html data-dashboard-build="${build}" `),
  );
  files["/relay.html"] = relayIntegrity(out, "relay.html");
  return {
    __JIG_SW_CACHE_NAME__: JSON.stringify(build),
    __JIG_SW_SHELL_FILES__: JSON.stringify(files),
  };
}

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
        "apple-touch-icon.png",
        "favicon.svg",
        "icon-192.png",
        "icon-512.png",
        "icon-maskable-512.png",
        "license.third-party.txt",
        "main.js",
        "manifest.webmanifest",
        "manrope.ttf",
        "package.json",
        "relay.html",
        "relay.js",
        "styles.css",
        "sw.js",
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
function writeManifest(root: string, dir: string, out: string, build?: Build) {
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
        version: build === undefined ? version : versionOf(build),
        type: "module",
        main: "main.js",
        ...(commands.length === 0 ? {} : { bin: Object.fromEntries(commands) }),
      },
      null,
      2,
    )}\n`,
  );
}

const SESSION = "packages/hub/src/storage/postgres/session";
/** Where the Hub's own code starts its worker thread for PostgreSQL. */
const WORKER_FILE = 'new URL("./session-worker.ts", import.meta.url), {';

/** Put the worker's program into the Hub's as text, so the installed Hub stays
 * one file that its digest covers. */
async function sessionWorker(root: string) {
  const result = await Bun.build({
    entrypoints: [join(root, `${SESSION}-worker.ts`)],
    root,
    target: "bun",
    format: "esm",
    packages: "bundle",
    env: "disable",
    metafile: true,
    throw: false,
  });
  const [program] = result.outputs;
  if (!result.success || !program || !result.metafile)
    throw new BuildError(
      `packages/hub: the session worker failed: ${result.logs.map(String).join("; ")}`,
    );
  const starter = realpathSync(join(root, `${SESSION}.ts`));
  const [before, after, ...more] = readFileSync(starter, "utf8").split(
    WORKER_FILE,
  );
  if (before === undefined || after === undefined || more.length)
    throw new BuildError(`${SESSION}.ts: starts its worker in another way`);
  const contents = `${before}${JSON.stringify(await program.text())}, { eval: true,${after}`;
  const plugin: BunPlugin = {
    name: "session-worker",
    setup(build) {
      build.onLoad({ filter: /[\\/]postgres[\\/]session\.ts$/ }, ({ path }) =>
        realpathSync(path) === starter ? { contents, loader: "ts" } : undefined,
      );
    },
  };
  return { inputs: Object.keys(result.metafile.inputs), plugin };
}

async function bundleEntry(
  root: string,
  dir: string,
  out: string,
  entry: "main" | "relay" | "sw",
  {
    define,
    plugins = [],
  }: { define?: Record<string, string>; plugins?: BunPlugin[] } = {},
): Promise<string[]> {
  const result = await Bun.build({
    entrypoints: [join(root, dir, "src", `${entry}.ts`)],
    outdir: out,
    root,
    target: entry === "main" ? "bun" : "browser",
    format: entry === "sw" ? "iife" : "esm",
    minify: false,
    sourcemap: "none",
    packages: "bundle",
    naming: "[name].js",
    ...(define ? { define } : {}),
    plugins,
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
  return Object.keys(result.metafile.inputs);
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
  build?: Build,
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
  const worker = dir === "packages/hub" ? await sessionWorker(root) : undefined;
  inputs.push(
    ...(worker?.inputs ?? []),
    // Only the program says its build: what a hub serves to a browser that
    // is not signed in must not name its version.
    ...(await bundleEntry(root, dir, out, "main", {
      plugins: worker ? [worker.plugin] : [],
      ...(build && { define: { __JIG_BUILD__: JSON.stringify(build) } }),
    })),
  );
  if (beside) {
    beside.write(out);
    inputs.push(...(await bundleEntry(root, dir, out, "relay")));
    inputs.push(
      ...(await bundleEntry(root, dir, out, "sw", {
        define: relayShell(out),
      })),
    );
  }
  const taken = rootRelative(root, inputs);
  const outside = outsideInputs(
    taken,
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
  writeManifest(root, dir, out, build);
  return {
    files: artifactFiles(dir),
    digest: artifactDigest(out),
    inputs: taken,
  };
}
