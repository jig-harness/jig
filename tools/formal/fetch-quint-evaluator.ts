// Ensures Quint's pinned Rust evaluator binary is installed under ~/.quint
// without calling GitHub's unauthenticated REST API (api.github.com).
//
// Reads tools.quint from formal/hub/index.json, resolves the matching evaluator
// version and platform asset from @informalsystems/quint, reuses any cached
// executable, and on a cold cache downloads the archive from the direct GitHub
// release URL into ~/.quint/rust-evaluator-<version>/quint_evaluator.
//
// Exit 0: evaluator already cached (fetches=0) or fetched and installed (fetches=1).
// Exit 1: download, verification, or extraction failed.
// Exit 2: index or Quint package metadata could not be read.
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cli } from "../../lib/cli.ts";
import { failed, ok, type Outcome } from "../../plugin/shared/outcome.ts";
import { runRooted } from "../packages/child.ts";
import { loadIndex } from "./hub-models/index-file.ts";

const RELEASE_BASE_URL = "https://github.com/quint-co/quint/releases/download";
const FETCH_TIMEOUT_MS = 60_000;
const MAX_REDIRECTS = 5;
const VERSION_PATTERN = /^v[0-9]+\.[0-9]+\.[0-9]+([-.][A-Za-z0-9.]+)?$/;
const TRIPLE_PATTERN = /^[a-z0-9_-]+$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface EvaluatorSpec {
  readonly version: string;
  readonly triple: string;
  readonly archive: ".tar.gz" | ".zip";
  readonly executable: string;
}

export interface EnsureResult {
  readonly fetched: boolean;
  readonly fetches: 0 | 1;
  readonly executablePath: string;
  readonly version: string;
  readonly url?: string;
}

export interface EnsureOptions {
  readonly spec: EvaluatorSpec;
  readonly env: Record<string, string | undefined>;
  readonly releaseBaseUrl?: string;
  readonly allowHttp?: boolean;
}

/** Quint's configuration directory: ~/.quint unless QUINT_HOME names another. */
export function quintHomeDir(env: Record<string, string | undefined>): string {
  return env.QUINT_HOME ?? join(env.HOME ?? homedir(), ".quint");
}

/** Direct GitHub release download URL for the evaluator archive. */
export function evaluatorArchiveUrl(
  spec: EvaluatorSpec,
  releaseBaseUrl = RELEASE_BASE_URL,
): string {
  const asset = `quint_evaluator-${spec.triple}${spec.archive}`;
  return `${releaseBaseUrl.replace(/\/$/, "")}/evaluator/${spec.version}/${asset}`;
}

function hasExecutable(path: string): boolean {
  if (!existsSync(path)) return false;
  const stat = statSync(path);
  if (!stat.isFile() || stat.size === 0) return false;
  return process.platform === "win32" || (stat.mode & 0o111) !== 0;
}

function checkProtocol(url: string, allowHttp: boolean): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `invalid download URL: ${url}`;
  }
  if (parsed.protocol === "https:") return undefined;
  if (allowHttp && parsed.protocol === "http:") return undefined;
  return `refusing non-HTTPS download URL: ${url}`;
}

async function fetchOnce(url: string): Promise<Outcome<Response, "download">> {
  try {
    return ok(
      await fetch(url, {
        redirect: "manual",
        headers: { "User-Agent": "jig-quint-evaluator-fetch" },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      }),
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return failed("download", `failed to fetch ${url}: ${detail}`);
  }
}

async function readResponseBytes(
  url: string,
  response: Response,
): Promise<Outcome<Uint8Array, "download">> {
  if (!response.ok)
    return failed(
      "download",
      `HTTP ${response.status} ${response.statusText} fetching ${url}`,
    );
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength === 0)
    return failed("download", `downloaded archive from ${url} is empty`);
  return ok(bytes);
}

async function downloadArchive(
  startUrl: string,
  allowHttp: boolean,
): Promise<Outcome<Uint8Array, "download">> {
  let current = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const protocolProblem = checkProtocol(current, allowHttp);
    if (protocolProblem !== undefined)
      return failed("download", protocolProblem);
    const fetched = await fetchOnce(current);
    if (!fetched.ok) return fetched;
    const response = fetched.value;
    if (!REDIRECT_STATUSES.has(response.status))
      return readResponseBytes(current, response);
    const location = response.headers.get("location");
    if (!location)
      return failed("download", `redirect from ${current} had no Location`);
    current = new URL(location, current).toString();
  }
  return failed("download", `too many redirects fetching ${startUrl}`);
}

function isUnsafeTarEntry(entry: string): boolean {
  const normalized = entry.replaceAll("\\", "/");
  return normalized.startsWith("/") || normalized.split("/").includes("..");
}

async function verifyTarEntries(
  archivePath: string,
  unpackDir: string,
): Promise<Outcome<void, "extract">> {
  const list = await runRooted(["tar", "-tzf", archivePath], {
    cwd: unpackDir,
    env: process.env,
    timeoutSec: 30,
  });
  if (list.code !== 0)
    return failed(
      "extract",
      `tar could not list archive: ${list.output.trim() || `exit ${list.code}`}`,
    );
  const bad = list.output
    .split("\n")
    .map((line) => line.trim())
    .find((entry) => entry !== "" && isUnsafeTarEntry(entry));
  return bad === undefined
    ? ok(undefined)
    : failed("extract", `refusing unsafe archive entry: ${bad}`);
}

async function unpackTarGz(
  archivePath: string,
  unpackDir: string,
  executable: string,
): Promise<Outcome<string, "extract">> {
  const listed = await verifyTarEntries(archivePath, unpackDir);
  if (!listed.ok) return listed;
  const extract = await runRooted(
    ["tar", "-xzf", archivePath, "-C", unpackDir, "--no-same-owner"],
    { cwd: unpackDir, env: process.env, timeoutSec: 30 },
  );
  if (extract.code !== 0)
    return failed(
      "extract",
      `tar could not extract archive: ${extract.output.trim() || `exit ${extract.code}`}`,
    );
  const candidate = join(unpackDir, executable);
  if (!existsSync(candidate))
    return failed(
      "extract",
      `archive did not contain expected binary ${executable}`,
    );
  const stat = lstatSync(candidate);
  if (!stat.isFile() || stat.size === 0)
    return failed(
      "extract",
      `extracted ${executable} is not a non-empty regular file`,
    );
  chmodSync(candidate, 0o755);
  return ok(candidate);
}

function recordSummary(
  env: Record<string, string | undefined>,
  result: EnsureResult,
): void {
  const summaryPath = env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  const cacheState = env.QUINT_CACHE_HIT === "true" ? "hit" : "miss";
  const action = result.fetched
    ? "fetched from release URL"
    : `reused from \`${result.executablePath}\``;
  appendFileSync(
    summaryPath,
    `- Quint cache (\`${cacheState}\`): Rust evaluator \`${result.version}\` ${action} (fetches: ${result.fetches})\n`,
  );
}

/** Ensure the pinned Quint Rust evaluator binary exists in QUINT_HOME. */
export async function ensureQuintEvaluator(
  options: EnsureOptions,
): Promise<Outcome<EnsureResult, "download" | "extract">> {
  const { spec, env, allowHttp = false } = options;
  if (spec.archive !== ".tar.gz")
    return failed("extract", `unsupported evaluator archive: ${spec.archive}`);
  const home = quintHomeDir(env);
  const evaluatorDir = join(home, `rust-evaluator-${spec.version}`);
  const executablePath = join(evaluatorDir, spec.executable);
  if (hasExecutable(executablePath)) {
    const result: EnsureResult = {
      fetched: false,
      fetches: 0,
      executablePath,
      version: spec.version,
    };
    recordSummary(env, result);
    return ok(result);
  }
  const url = evaluatorArchiveUrl(spec, options.releaseBaseUrl);
  const downloaded = await downloadArchive(url, allowHttp);
  if (!downloaded.ok) return downloaded;

  mkdirSync(home, { recursive: true });
  const stage = mkdtempSync(join(home, ".rust-evaluator-stage-"));
  try {
    const archivePath = join(stage, "evaluator.tar.gz");
    const unpackDir = join(stage, "unpack");
    mkdirSync(unpackDir);
    writeFileSync(archivePath, downloaded.value);
    const extracted = await unpackTarGz(
      archivePath,
      unpackDir,
      spec.executable,
    );
    if (!extracted.ok) return extracted;
    mkdirSync(evaluatorDir, { recursive: true });
    renameSync(extracted.value, executablePath);
    const result: EnsureResult = {
      fetched: true,
      fetches: 1,
      executablePath,
      version: spec.version,
      url,
    };
    recordSummary(env, result);
    return ok(result);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

const RESOLVE_SCRIPT = [
  'const { join, dirname } = require("node:path");',
  'const { realpathSync } = require("node:fs");',
  'const cliPath = Bun.which("quint");',
  'if (!cliPath) throw new Error("quint binary not found in bunx PATH");',
  "const dir = dirname(realpathSync(cliPath));",
  'const bm = require(join(dir, "rust/binaryManager.js"));',
  'const dl = require(join(dir, "download.js"));',
  "const target = dl.releaseTarget(process.platform, process.arch);",
  "if (target.isLeft()) throw new Error(String(target.value));",
  "console.log(JSON.stringify({",
  "  version: bm.QUINT_EVALUATOR_VERSION,",
  "  triple: target.value.triple,",
  "  archive: target.value.archive,",
  '  executable: process.platform === "win32" ? "quint_evaluator.exe" : "quint_evaluator",',
  "}));",
].join(" ");

function isValidSpec(value: Partial<EvaluatorSpec>): value is EvaluatorSpec {
  const validVersion =
    typeof value.version === "string" && VERSION_PATTERN.test(value.version);
  const validTriple =
    typeof value.triple === "string" && TRIPLE_PATTERN.test(value.triple);
  const validArchive = value.archive === ".tar.gz" || value.archive === ".zip";
  const validExe =
    typeof value.executable === "string" && value.executable !== "";
  return validVersion && validTriple && validArchive && validExe;
}

function parseEvaluatorSpec(line: string): Outcome<EvaluatorSpec, "resolve"> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return failed("resolve", `invalid quint metadata JSON: ${line}`);
  }
  const spec = parsed as Partial<EvaluatorSpec>;
  return isValidSpec(spec)
    ? ok(spec)
    : failed("resolve", `unexpected quint evaluator metadata: ${line}`);
}

async function resolveEvaluatorSpec(
  quintVersion: string,
  env: Record<string, string | undefined>,
): Promise<Outcome<EvaluatorSpec, "resolve">> {
  const run = await runRooted(
    [
      "bunx",
      "--package",
      `@informalsystems/quint@${quintVersion}`,
      "bun",
      "-e",
      RESOLVE_SCRIPT,
    ],
    { cwd: tmpdir(), env, timeoutSec: 120 },
  );
  if (run.code !== 0)
    return failed(
      "resolve",
      `could not resolve evaluator version from @informalsystems/quint@${quintVersion}: ${run.output.trim() || `exit ${run.code}`}`,
    );
  const line = run.output.trim().split("\n").filter(Boolean).at(-1);
  return line === undefined
    ? failed("resolve", "quint metadata command produced no output")
    : parseEvaluatorSpec(line);
}

async function main(argv: string[]): Promise<number> {
  const root = resolve(argv[0] ?? ".");
  const loaded = loadIndex(root);
  if (loaded.index === undefined) {
    console.error(`quint-evaluator: ${loaded.problems.join("; ")}`);
    return 2;
  }
  const spec = await resolveEvaluatorSpec(
    loaded.index.tools.quint,
    process.env,
  );
  if (!spec.ok) {
    console.error(`quint-evaluator: ${spec.failure.reason}`);
    return 2;
  }
  const ensured = await ensureQuintEvaluator({
    spec: spec.value,
    env: process.env,
  });
  if (!ensured.ok) {
    console.error(`quint-evaluator: ${ensured.failure.reason}`);
    return 1;
  }
  const cacheHit = process.env.QUINT_CACHE_HIT || "unknown";
  const r = ensured.value;
  console.log(
    r.fetched
      ? `quint-evaluator: fetched ${r.version} from ${r.url} to ${r.executablePath} (cache-hit=${cacheHit}, fetches=1)`
      : `quint-evaluator: cached ${r.version} at ${r.executablePath} (cache-hit=${cacheHit}, fetches=0)`,
  );
  return 0;
}

if (import.meta.main) cli(() => main(process.argv.slice(2)));
