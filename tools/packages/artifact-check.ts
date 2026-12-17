// Scope: the checks on a built artifact and the install test. The static
// check holds the artifact's files to an explicit list and rejects a
// manifest with scripts or dependencies, build or proof tools, a
// `node_modules` directory, run-time imports other than built-ins and the
// checkout's own paths in the bytes. The install test copies the artifact
// into a fresh directory outside the checkout, runs it with an allow-listed
// environment (temporary home and XDG directories, no inherited variable),
// with network access, name lookups, shells, workers and child processes
// denied (a check on our own artifacts, not a sandbox), and checks that it left
// its files as they were.
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { walk } from "../../lib/files.ts";
import { isRecord } from "../../lib/record.ts";
import { exitProblem } from "./exit-status.ts";

/** What an artifact holds: the program and its manifest. */
export const EXPECTED_FILES = ["main.js", "package.json"];

/** Manifest fields that make an install run or fetch something. */
const FORBIDDEN_FIELDS = [
  "scripts",
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
  "bundledDependencies",
  "bundleDependencies",
  "workspaces",
  "trustedDependencies",
  "overrides",
];

/** Build and proof tools no installed artifact may name. */
export const BUILD_TOOLS =
  /(^|[^\w-])(turbo|typescript|tsc|biome|fallow|esbuild|lefthook|playwright-core|drizzle-kit|lean|lake|tlc|apalache)($|[^\w-])/;

const DENY_PRELOAD = join(import.meta.dir, "deny-network.ts");

export interface ArtifactOptions {
  /** The files the artifact must hold, exactly. */
  expected?: string[];
  /** Paths that must not appear in any file's bytes (the checkout, the build directory). */
  forbiddenPaths?: string[];
}

/**
 * The modules an installed artifact may import: built-ins that neither reach
 * the network nor start a process or a worker nor load another module by a
 * computed name. A list of what is allowed, so a module nobody thought of
 * (`bun`, `undici`, `ws`, `node:dgram`) is refused.
 */
export const ALLOWED_MODULES = new Set([
  "assert",
  "assert/strict",
  "buffer",
  "crypto",
  "events",
  "fs",
  "fs/promises",
  "os",
  "path",
  "path/posix",
  "path/win32",
  "perf_hooks",
  "process",
  "querystring",
  "stream",
  "stream/promises",
  "string_decoder",
  "timers",
  "timers/promises",
  "url",
  "util",
  "util/types",
  "zlib",
]);

/** The module without a `node:` prefix. */
const moduleName = (specifier: string): string =>
  specifier.startsWith("node:") ? specifier.slice(5) : specifier;

const isAllowed = (specifier: string): boolean =>
  ALLOWED_MODULES.has(moduleName(specifier));

/** A load whose module name is not a literal, and the ways to reach a built-in without an import. */
const COMPUTED_LOAD =
  /\b(?:import|require|__require|import\.meta\.require)\s*\(\s*[^"'`\s)]|\bcreateRequire\b|\bgetBuiltinModule\b|\bprocess\s*\.\s*binding\b/;

/** Literal loads the scanner does not report: the bundler writes a CommonJS `require` as `__require`. */
const LITERAL_LOAD =
  /(?:\b__require|\brequire|\bimport\.meta\.require)\s*\(\s*(["'`])([^"'`]+)\1/g;

/** Taking names out of `Bun` (`const { fetch } = Bun`) reaches what the preload cannot replace. */
const BUN_DESTRUCTURE = /\b(?:const|let|var)\s*\{[^}]*\}\s*=\s*Bun\b/;

function requireProblems(file: string, text: string): string[] {
  const off = [...text.matchAll(LITERAL_LOAD)]
    .map((m) => m[2] ?? "")
    .filter((spec) => !isAllowed(spec));
  return [...new Set(off)].map(
    (spec) =>
      `${file} requires ${spec}; only these built-in modules may be loaded: ${[...ALLOWED_MODULES].join(", ")}`,
  );
}

/** What is wrong with the artifact in `dir`; empty when it is as it should be. */
export function artifactProblems(
  dir: string,
  options: ArtifactOptions = {},
): string[] {
  const expected = [...(options.expected ?? EXPECTED_FILES)].sort();
  const problems: string[] = [];
  const files = walk(dir, [], true).map((f) => f.replaceAll("\\", "/"));
  if (files.some((f) => f.split("/").includes("node_modules")))
    problems.push("the artifact holds a node_modules directory");
  const extra = files.filter((f) => !expected.includes(f));
  const missing = expected.filter((f) => !files.includes(f));
  if (extra.length) problems.push(`unexpected files: ${extra.join(", ")}`);
  if (missing.length) problems.push(`missing files: ${missing.join(", ")}`);
  for (const file of files.filter((f) => expected.includes(f)))
    problems.push(...fileProblems(dir, file, options));
  return problems;
}

function fileProblems(
  dir: string,
  file: string,
  options: ArtifactOptions,
): string[] {
  const text = readFileSync(join(dir, file)).toString("utf8");
  const problems = (options.forbiddenPaths ?? [])
    .filter((path) => path !== "" && text.includes(path))
    .map((path) => `${file} holds the checkout path ${path}`);
  if (file === "package.json") return [...problems, ...manifestProblems(text)];
  if (!/\.(c|m)?js$/.test(file)) return problems;
  problems.push(...importProblems(file, text));
  problems.push(...requireProblems(file, text));
  if (BUN_DESTRUCTURE.test(text))
    problems.push(
      `${file} takes names out of Bun by destructuring; use them as Bun.<name> so the install test can deny them`,
    );
  if (COMPUTED_LOAD.test(text))
    problems.push(
      `${file} loads a module by a computed name or reaches a built-in without an import (import(), require(), createRequire or getBuiltinModule with a non-literal)`,
    );
  if (BUN_FETCH.test(text))
    problems.push(`${file} uses Bun.fetch, which the install test cannot deny`);
  return problems;
}

function manifestProblems(text: string): string[] {
  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch {
    return ["package.json is not JSON"];
  }
  if (!isRecord(manifest)) return ["package.json is not an object"];
  const problems = FORBIDDEN_FIELDS.filter((f) => f in manifest).map(
    (f) =>
      `the manifest has \`${f}\`; an installed artifact has no scripts and no dependencies`,
  );
  if (BUILD_TOOLS.test(JSON.stringify(manifest)))
    problems.push("the manifest names a build or proof tool");
  return problems;
}

/** `Bun.fetch` is read-only, so the install test cannot deny it; the bytes are checked. */
const BUN_FETCH = /\bBun\s*(\.\s*fetch\b|\[\s*["'`]fetch["'`]\s*\])/;

function importProblems(file: string, text: string): string[] {
  const problems: string[] = [];
  for (const entry of new Bun.Transpiler({ loader: "js" }).scanImports(
    text.replace(/^#!.*/, ""),
  )) {
    if (!isAllowed(entry.path))
      problems.push(
        `${file} imports ${entry.path}; only these built-in modules may be imported: ${[...ALLOWED_MODULES].join(", ")}`,
      );
    if (BUILD_TOOLS.test(entry.path))
      problems.push(`${file} imports the build or proof tool ${entry.path}`);
  }
  return problems;
}

/** What the install test learned. */
export interface InstallResult {
  problems: string[];
  /** What the program printed. */
  stdout: string;
  /** How many installed files the run compared with the list. */
  checked: number;
}

/** The environment an installed program is given: nothing inherited. */
export function installEnv(base: string, log: string): Record<string, string> {
  const dirs = {
    HOME: join(base, "home"),
    XDG_CONFIG_HOME: join(base, "home", ".config"),
    XDG_DATA_HOME: join(base, "home", ".local", "share"),
    XDG_CACHE_HOME: join(base, "home", ".cache"),
    XDG_STATE_HOME: join(base, "home", ".local", "state"),
    TMPDIR: join(base, "tmp"),
    TEMP: join(base, "tmp"),
    TMP: join(base, "tmp"),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  const system = process.env.SystemRoot;
  return {
    ...dirs,
    PATH: join(base, "empty-bin"),
    NO_COLOR: "1",
    JIG_NETWORK_DENIED_LOG: log,
    ...(system === undefined ? {} : { SystemRoot: system }),
  };
}

/**
 * Install the artifact in `dir` into a fresh directory outside `checkout`
 * and run it. The run is bounded by `timeoutMs`.
 */
export function installAndRun(
  dir: string,
  checkout: string,
  options: ArtifactOptions & { timeoutMs?: number; file?: string } = {},
): InstallResult {
  const expected = [...(options.expected ?? EXPECTED_FILES)].sort();
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-install-")));
  const real = realpathSync.native(checkout);
  const problems: string[] = [];
  try {
    if (base === real || base.startsWith(real + sep))
      return {
        problems: ["the install directory is inside the checkout"],
        stdout: "",
        checked: 0,
      };
    const prefix = join(base, "prefix");
    cpSync(dir, prefix, { recursive: true });
    const log = join(base, "network-denied.log");
    const env = installEnv(base, log);
    mkdirSync(env.PATH as string, { recursive: true });
    const run = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        // A missing module is an error, never a download.
        "--no-install",
        "--preload",
        DENY_PRELOAD,
        join(prefix, options.file ?? "main.js"),
      ],
      {
        cwd: prefix,
        env,
        stdout: "pipe",
        stderr: "pipe",
        timeout: options.timeoutMs ?? 30_000,
        killSignal: "SIGKILL",
      },
    );
    const stdout = run.stdout.toString();
    const ended = exitProblem(
      "the installed program",
      run,
      options.timeoutMs ?? 30_000,
    );
    if (ended) problems.push(`${ended}: ${run.stderr.toString().trim()}`);
    if (existsSync(log))
      problems.push(
        `the installed program tried to reach the network or start a process: ${readFileSync(log, "utf8").trim().split("\n").join(", ")}`,
      );
    const after = walk(prefix, [], true).map((f) => f.replaceAll("\\", "/"));
    if (after.join("\n") !== expected.join("\n"))
      problems.push(
        `the run changed the installed files: now ${after.join(", ")}`,
      );
    return { problems, stdout, checked: after.length };
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}
