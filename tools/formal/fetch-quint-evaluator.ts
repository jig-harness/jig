// Ensures Quint's pinned Rust evaluator binary is installed under ~/.quint
// without calling GitHub's unauthenticated REST API (api.github.com).
//
// Reads tools.quint and tools.apalache from formal/hub/index.json and the
// matching evaluator version and SHA-256 digests from formal/quint-evaluator.json.
//
//   bun tools/formal/fetch-quint-evaluator.ts                   ensure evaluator
//   bun tools/formal/fetch-quint-evaluator.ts --github-outputs  emit CI outputs
//
// Exit 0: outputs emitted, cached binary verified (fetches=0), or fetched (fetches=1).
// Exit 1: download, digest verification, extraction, or installation failed.
// Exit 2: index, pin file, platform, or CLI arguments are invalid.
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { cli, strictOptions } from "../../lib/cli.ts";
import { isRecord } from "../../lib/record.ts";
import { failed, ok, type Outcome } from "../../plugin/shared/outcome.ts";
import { runRooted } from "../packages/child.ts";
import { sha256 } from "./hub-models/catalog-ops.ts";
import { loadIndex } from "./hub-models/index-file.ts";

export const PIN_PATH = "formal/quint-evaluator.json";
const RELEASE_BASE_URL = "https://github.com/quint-co/quint/releases/download";
const ALLOWED_RELEASE_HOSTS = new Set([
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
]);
const FETCH_TIMEOUT_MS = 60_000;
const MAX_REDIRECTS = 5;
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAX_BINARY_BYTES = 64 * 1024 * 1024;
const MAX_TAR_ENTRIES = 16;
const SEMVER_PATTERN =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?$/;
const EVALUATOR_VERSION_PATTERN =
  /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const EXECUTABLE_NAME = "quint_evaluator";
const USAGE = "usage: fetch-quint-evaluator.ts [--github-outputs] [root]";

export type SupportedTriple =
  | "x86_64-unknown-linux-gnu"
  | "aarch64-unknown-linux-gnu"
  | "x86_64-apple-darwin"
  | "aarch64-apple-darwin";

export interface TargetDigests {
  readonly archiveSha256: string;
  readonly binarySha256: string;
}

export interface EvaluatorPin {
  readonly quint: string;
  readonly apalache: string;
  readonly evaluator: string;
  readonly targets: Readonly<Record<SupportedTriple, TargetDigests>>;
}

export interface EvaluatorSpec {
  readonly version: string;
  readonly triple: SupportedTriple;
  readonly archiveSha256: string;
  readonly binarySha256: string;
}

export interface EnsureResult {
  readonly fetched: boolean;
  readonly fetches: 0 | 1;
  readonly executablePath: string;
  readonly version: string;
  readonly cacheState: CacheState;
  readonly url?: string;
}

export type CacheState = "hit" | "miss" | "unknown";

export type FetchTransport = (
  url: string,
  init: RequestInit,
) => Promise<Response>;

export interface EnsureOptions {
  readonly spec: EvaluatorSpec;
  readonly env: Record<string, string | undefined>;
  readonly apalacheVersion?: string;
  readonly signal?: AbortSignal;
  readonly transport?: FetchTransport;
  readonly maxArchiveBytes?: number;
}

const SUPPORTED_TRIPLES: readonly SupportedTriple[] = [
  "x86_64-unknown-linux-gnu",
  "aarch64-unknown-linux-gnu",
  "x86_64-apple-darwin",
  "aarch64-apple-darwin",
];

/** Quint's configuration directory: ~/.quint unless QUINT_HOME names another. */
export function quintHomeDir(env: Record<string, string | undefined>): string {
  return env.QUINT_HOME ?? join(env.HOME ?? homedir(), ".quint");
}

/** Normalize the cache state reported by actions/cache once for every output. */
export function cacheStateOf(
  env: Record<string, string | undefined>,
): CacheState {
  if (env.QUINT_CACHE_HIT === "true") return "hit";
  if (env.QUINT_CACHE_HIT === "false" || env.GITHUB_ACTIONS === "true")
    return "miss";
  return "unknown";
}

/** Map platform and architecture to a supported POSIX evaluator target. */
export function supportedTriple(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): Outcome<SupportedTriple, "platform"> {
  const cpu = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : null;
  if (platform === "linux" && cpu !== null)
    return ok(`${cpu}-unknown-linux-gnu` as SupportedTriple);
  if (platform === "darwin" && cpu !== null)
    return ok(`${cpu}-apple-darwin` as SupportedTriple);
  return failed(
    "platform",
    `unsupported platform for tar.gz evaluator installer: ${platform}/${arch}`,
  );
}

/** Direct GitHub release download URL for the evaluator archive. */
export function evaluatorArchiveUrl(spec: EvaluatorSpec): string {
  const asset = `${EXECUTABLE_NAME}-${spec.triple}.tar.gz`;
  return `${RELEASE_BASE_URL}/evaluator/${spec.version}/${asset}`;
}

function parseTargetDigests(
  raw: unknown,
  triple: string,
): Outcome<TargetDigests, "config"> {
  if (!isRecord(raw))
    return failed("config", `${PIN_PATH}: targets.${triple} must be an object`);
  const { archiveSha256, binarySha256 } = raw;
  if (
    typeof archiveSha256 !== "string" ||
    !SHA256_PATTERN.test(archiveSha256) ||
    typeof binarySha256 !== "string" ||
    !SHA256_PATTERN.test(binarySha256)
  )
    return failed(
      "config",
      `${PIN_PATH}: targets.${triple} must carry 64-hex archiveSha256 and binarySha256`,
    );
  return ok({ archiveSha256, binarySha256 });
}

function parseTargets(
  raw: unknown,
): Outcome<Record<SupportedTriple, TargetDigests>, "config"> {
  if (!isRecord(raw))
    return failed("config", `${PIN_PATH}: targets must be an object`);
  const parsed = {} as Record<SupportedTriple, TargetDigests>;
  for (const triple of SUPPORTED_TRIPLES) {
    const entry = parseTargetDigests(raw[triple], triple);
    if (!entry.ok) return entry;
    parsed[triple] = entry.value;
  }
  return ok(parsed);
}

function loadPinDocument(
  root: string,
): Outcome<Record<string, unknown>, "config"> {
  const path = join(root, PIN_PATH);
  if (!existsSync(path)) return failed("config", `${PIN_PATH} does not exist`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return failed("config", `${PIN_PATH} is not JSON: ${detail}`);
  }
  return isRecord(parsed)
    ? ok(parsed)
    : failed("config", `${PIN_PATH} must be a JSON object`);
}

/** Load and strictly validate tool versions and evaluator digests. */
export function loadEvaluatorPin(
  root: string,
): Outcome<EvaluatorPin, "config"> {
  const loaded = loadIndex(root);
  if (loaded.index === undefined)
    return failed("config", loaded.problems.join("; "));
  const { quint, apalache } = loaded.index.tools;
  if (!SEMVER_PATTERN.test(quint))
    return failed("config", `invalid SemVer tools.quint: ${quint}`);
  if (!SEMVER_PATTERN.test(apalache))
    return failed("config", `invalid SemVer tools.apalache: ${apalache}`);
  const doc = loadPinDocument(root);
  if (!doc.ok) return doc;
  const { quint: pinQuint, evaluator, targets } = doc.value;
  if (pinQuint !== quint)
    return failed(
      "config",
      `${PIN_PATH} pins quint ${String(pinQuint)}, but formal/hub/index.json pins ${quint}`,
    );
  if (
    typeof evaluator !== "string" ||
    !EVALUATOR_VERSION_PATTERN.test(evaluator)
  )
    return failed(
      "config",
      `${PIN_PATH} has invalid evaluator version: ${String(evaluator)}`,
    );
  const parsedTargets = parseTargets(targets);
  if (!parsedTargets.ok) return parsedTargets;
  return ok({ quint, apalache, evaluator, targets: parsedTargets.value });
}

function validateSpec(spec: EvaluatorSpec): string | undefined {
  if (!EVALUATOR_VERSION_PATTERN.test(spec.version))
    return `invalid evaluator version: ${spec.version}`;
  if (!SUPPORTED_TRIPLES.includes(spec.triple))
    return `unsupported evaluator target: ${spec.triple}`;
  if (!SHA256_PATTERN.test(spec.archiveSha256))
    return `invalid archive SHA-256: ${spec.archiveSha256}`;
  if (!SHA256_PATTERN.test(spec.binarySha256))
    return `invalid binary SHA-256: ${spec.binarySha256}`;
  return undefined;
}

function checkAllowedReleaseUrl(rawUrl: string): Outcome<URL, "download"> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return failed("download", `invalid download URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:")
    return failed("download", `refusing non-HTTPS download URL: ${rawUrl}`);
  if (!ALLOWED_RELEASE_HOSTS.has(parsed.hostname))
    return failed(
      "download",
      `refusing unapproved download host ${parsed.hostname}: ${rawUrl}`,
    );
  return ok(parsed);
}

async function fetchHop(
  url: string,
  signal: AbortSignal,
  transport: FetchTransport,
): Promise<Outcome<Response, "download">> {
  try {
    return ok(
      await transport(url, {
        redirect: "manual",
        headers: { "User-Agent": "jig-quint-evaluator-fetch" },
        signal,
      }),
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return failed("download", `failed to fetch ${url}: ${detail}`);
  }
}

async function readBoundedBytes(
  url: string,
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Outcome<Uint8Array, "download">> {
  if (!response.ok)
    return failed(
      "download",
      `HTTP ${response.status} ${response.statusText} fetching ${url}`,
    );
  if (response.body === null)
    return failed("download", `response from ${url} had no body`);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      if (signal.aborted)
        return failed("download", `aborted while reading ${url}`);
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return failed(
          "download",
          `archive from ${url} exceeded ${maxBytes} byte limit`,
        );
      }
      chunks.push(next.value);
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return failed("download", `error reading body from ${url}: ${detail}`);
  }
  if (total === 0)
    return failed("download", `downloaded archive from ${url} is empty`);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return ok(merged);
}

function nextRedirectUrl(
  current: string,
  location: string | null,
): Outcome<string, "download"> {
  if (!location)
    return failed("download", `redirect from ${current} had no Location`);
  try {
    return ok(new URL(location, current).toString());
  } catch {
    return failed(
      "download",
      `redirect from ${current} had invalid Location: ${location}`,
    );
  }
}

async function downloadArchive(
  startUrl: string,
  signal: AbortSignal,
  transport: FetchTransport,
  maxBytes: number,
): Promise<Outcome<Uint8Array, "download">> {
  let current = startUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const checked = checkAllowedReleaseUrl(current);
    if (!checked.ok) return checked;
    const fetched = await fetchHop(current, signal, transport);
    if (!fetched.ok) return fetched;
    const response = fetched.value;
    if (!REDIRECT_STATUSES.has(response.status))
      return readBoundedBytes(current, response, maxBytes, signal);
    const next = nextRedirectUrl(current, response.headers.get("location"));
    if (!next.ok) return next;
    current = next.value;
  }
  return failed("download", `too many redirects fetching ${startUrl}`);
}

function isUnsafeTarEntry(entry: string): boolean {
  const normalized = entry.replaceAll("\\", "/");
  return normalized.startsWith("/") || normalized.split("/").includes("..");
}

function checkTarCompleted(
  run: Awaited<ReturnType<typeof runRooted>>,
  verb: string,
): Outcome<void, "extract"> {
  if (run.timedOut)
    return failed("extract", `tar timed out while ${verb} archive`);
  if (!run.reported)
    return failed(
      "extract",
      `tar ended without complete output while ${verb} archive`,
    );
  if (run.code !== 0)
    return failed(
      "extract",
      `tar failed while ${verb} archive: ${run.output.trim() || `exit ${run.code}`}`,
    );
  return ok(undefined);
}

function selectSafeExecutableMember(
  names: readonly string[],
  verbose: readonly string[],
): Outcome<string, "extract"> {
  if (names.length === 0 || names.length !== verbose.length)
    return failed("extract", "archive listing was empty or inconsistent");
  if (names.length > MAX_TAR_ENTRIES)
    return failed(
      "extract",
      `archive has ${names.length} entries, exceeding limit ${MAX_TAR_ENTRIES}`,
    );
  const matches: string[] = [];
  for (let i = 0; i < names.length; i++) {
    const name = names[i] as string;
    const mode = (verbose[i] as string)[0];
    if (isUnsafeTarEntry(name))
      return failed("extract", `refusing unsafe archive entry: ${name}`);
    if (mode !== "-" && mode !== "d")
      return failed(
        "extract",
        `refusing non-regular archive entry (${mode}): ${name}`,
      );
    const cleaned = name.replace(/^\.\//, "");
    if (cleaned === EXECUTABLE_NAME) {
      if (mode !== "-")
        return failed("extract", `${name} is not a regular file in archive`);
      matches.push(name);
    }
  }
  if (matches.length !== 1)
    return failed(
      "extract",
      `expected exactly 1 ${EXECUTABLE_NAME} member in archive, found ${matches.length}`,
    );
  return ok(matches[0] as string);
}

async function listArchiveMember(
  archivePath: string,
  unpackDir: string,
): Promise<Outcome<string, "extract">> {
  const plain = await runRooted(["tar", "-tzf", archivePath], {
    cwd: unpackDir,
    env: process.env,
    timeoutSec: 30,
  });
  const plainCheck = checkTarCompleted(plain, "listing");
  if (!plainCheck.ok) return plainCheck;
  const verbose = await runRooted(["tar", "-tzvf", archivePath], {
    cwd: unpackDir,
    env: process.env,
    timeoutSec: 30,
  });
  const verboseCheck = checkTarCompleted(verbose, "inspecting");
  if (!verboseCheck.ok) return verboseCheck;
  const names = plain.stdout
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  const lines = verbose.stdout
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  return selectSafeExecutableMember(names, lines);
}

function verifyExtractedFile(
  candidate: string,
  expectedSha256: string,
): Outcome<string, "extract"> {
  if (!existsSync(candidate))
    return failed("extract", `extracted ${EXECUTABLE_NAME} is missing`);
  const stat = lstatSync(candidate);
  if (!stat.isFile() || stat.nlink !== 1)
    return failed(
      "extract",
      `extracted ${EXECUTABLE_NAME} is not a single-link regular file`,
    );
  if (stat.size === 0 || stat.size > MAX_BINARY_BYTES)
    return failed(
      "extract",
      `extracted ${EXECUTABLE_NAME} size ${stat.size} is outside bounds`,
    );
  const actual = sha256(readFileSync(candidate));
  if (actual !== expectedSha256)
    return failed(
      "extract",
      `binary SHA-256 mismatch: expected ${expectedSha256}, got ${actual}`,
    );
  chmodSync(candidate, 0o755);
  return ok(candidate);
}

async function unpackTarGz(
  archivePath: string,
  unpackDir: string,
  expectedBinarySha256: string,
): Promise<Outcome<string, "extract">> {
  const member = await listArchiveMember(archivePath, unpackDir);
  if (!member.ok) return member;
  const extract = await runRooted(
    [
      "tar",
      "-xzf",
      archivePath,
      "-C",
      unpackDir,
      "--no-same-owner",
      "--",
      member.value,
    ],
    { cwd: unpackDir, env: process.env, timeoutSec: 30 },
  );
  const extractCheck = checkTarCompleted(extract, "extracting");
  if (!extractCheck.ok) return extractCheck;
  return verifyExtractedFile(
    join(unpackDir, EXECUTABLE_NAME),
    expectedBinarySha256,
  );
}

function checkRealDirectory(
  path: string,
  label: string,
): Outcome<void, "extract"> {
  if (!existsSync(path)) return ok(undefined);
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory())
      return failed("extract", `${label} is not a real directory: ${path}`);
    return ok(undefined);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return failed("extract", `cannot inspect ${label} ${path}: ${detail}`);
  }
}

function verifiedCachedExecutable(
  executablePath: string,
  expectedSha256: string,
): Outcome<boolean, "extract"> {
  if (!existsSync(executablePath)) return ok(false);
  try {
    const stat = lstatSync(executablePath);
    if (!stat.isFile() || stat.nlink !== 1) return ok(false);
    if (stat.size === 0 || stat.size > MAX_BINARY_BYTES) return ok(false);
    if ((stat.mode & 0o111) === 0) return ok(false);
    return ok(sha256(readFileSync(executablePath)) === expectedSha256);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return failed(
      "extract",
      `cannot inspect cached executable ${executablePath}: ${detail}`,
    );
  }
}

/** Remove retired versioned tool directories so prefix restores stay bounded. */
function pruneRetiredToolDirs(
  home: string,
  keepEvaluator: string,
  keepApalache: string | undefined,
): void {
  if (!existsSync(home)) return;
  try {
    if (!lstatSync(home).isDirectory()) return;
    const keepEvalDir = `rust-evaluator-${keepEvaluator}`;
    const keepApalacheDir =
      keepApalache === undefined ? undefined : `apalache-dist-${keepApalache}`;
    for (const name of readdirSync(home)) {
      const retiredEval =
        name.startsWith("rust-evaluator-") && name !== keepEvalDir;
      const retiredApalache =
        keepApalacheDir !== undefined &&
        name.startsWith("apalache-dist-") &&
        name !== keepApalacheDir;
      if (retiredEval || retiredApalache)
        rmSync(join(home, name), { recursive: true, force: true });
    }
  } catch {
    // Best-effort pruning; install checks surface real home directory errors.
  }
}

function recordSummary(
  env: Record<string, string | undefined>,
  line: string,
): void {
  const summaryPath = env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  try {
    appendFileSync(summaryPath, `${line}\n`);
  } catch {
    // Step summary is advisory telemetry and must not hide the primary result.
  }
}

async function installArchive(
  home: string,
  evaluatorDir: string,
  executablePath: string,
  archiveBytes: Uint8Array,
  expectedBinarySha256: string,
): Promise<Outcome<void, "extract">> {
  let stage: string | undefined;
  try {
    mkdirSync(home, { recursive: true });
    stage = mkdtempSync(join(home, ".rust-evaluator-stage-"));
    const archivePath = join(stage, "evaluator.tar.gz");
    const unpackDir = join(stage, "unpack");
    mkdirSync(unpackDir);
    writeFileSync(archivePath, archiveBytes);
    const extracted = await unpackTarGz(
      archivePath,
      unpackDir,
      expectedBinarySha256,
    );
    if (!extracted.ok) return extracted;
    mkdirSync(evaluatorDir, { recursive: true });
    if (existsSync(executablePath)) rmSync(executablePath, { force: true });
    renameSync(extracted.value, executablePath);
    return ok(undefined);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return failed("extract", `failed to install evaluator: ${detail}`);
  } finally {
    if (stage !== undefined) {
      try {
        rmSync(stage, { recursive: true, force: true });
      } catch {
        // Keep the primary install failure intact.
      }
    }
  }
}

/** Ensure the pinned Quint Rust evaluator binary exists in QUINT_HOME. */
export async function ensureQuintEvaluator(
  options: EnsureOptions,
): Promise<Outcome<EnsureResult, "config" | "download" | "extract">> {
  const { spec, env } = options;
  const specProblem = validateSpec(spec);
  if (specProblem !== undefined) return failed("config", specProblem);

  const cacheState = cacheStateOf(env);
  const home = quintHomeDir(env);
  const evaluatorDir = join(home, `rust-evaluator-${spec.version}`);
  const executablePath = join(evaluatorDir, EXECUTABLE_NAME);

  const homeCheck = checkRealDirectory(home, "QUINT_HOME");
  if (!homeCheck.ok) return homeCheck;
  const dirCheck = checkRealDirectory(evaluatorDir, "evaluator directory");
  if (!dirCheck.ok) return dirCheck;

  pruneRetiredToolDirs(home, spec.version, options.apalacheVersion);

  const cached = verifiedCachedExecutable(executablePath, spec.binarySha256);
  if (!cached.ok) return cached;
  if (cached.value) {
    const result: EnsureResult = {
      fetched: false,
      fetches: 0,
      executablePath,
      version: spec.version,
      cacheState,
    };
    recordSummary(
      env,
      `- Quint cache (\`${cacheState}\`): Rust evaluator \`${spec.version}\` verified at \`${executablePath}\` (fetches: 0)`,
    );
    return ok(result);
  }

  const url = evaluatorArchiveUrl(spec);
  const deadline = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const signal =
    options.signal === undefined
      ? deadline
      : AbortSignal.any([deadline, options.signal]);
  const downloaded = await downloadArchive(
    url,
    signal,
    options.transport ?? fetch,
    options.maxArchiveBytes ?? MAX_ARCHIVE_BYTES,
  );
  if (!downloaded.ok) {
    recordSummary(
      env,
      `- Quint cache (\`${cacheState}\`): Rust evaluator \`${spec.version}\` fetch failed (fetches: 1): ${downloaded.failure.reason}`,
    );
    return downloaded;
  }

  const actualArchiveSha256 = sha256(downloaded.value);
  if (actualArchiveSha256 !== spec.archiveSha256) {
    const reason = `archive SHA-256 mismatch: expected ${spec.archiveSha256}, got ${actualArchiveSha256}`;
    recordSummary(
      env,
      `- Quint cache (\`${cacheState}\`): Rust evaluator \`${spec.version}\` rejected (fetches: 1): ${reason}`,
    );
    return failed("download", reason);
  }

  const installed = await installArchive(
    home,
    evaluatorDir,
    executablePath,
    downloaded.value,
    spec.binarySha256,
  );
  if (!installed.ok) {
    recordSummary(
      env,
      `- Quint cache (\`${cacheState}\`): Rust evaluator \`${spec.version}\` install failed (fetches: 1): ${installed.failure.reason}`,
    );
    return installed;
  }

  const result: EnsureResult = {
    fetched: true,
    fetches: 1,
    executablePath,
    version: spec.version,
    cacheState,
    url,
  };
  recordSummary(
    env,
    `- Quint cache (\`${cacheState}\`): Rust evaluator \`${spec.version}\` fetched and verified (fetches: 1)`,
  );
  return ok(result);
}

function writeGitHubOutputs(
  pin: EvaluatorPin,
  env: Record<string, string | undefined>,
): number {
  const lines = [
    `quint=${pin.quint}`,
    `apalache=${pin.apalache}`,
    `evaluator=${pin.evaluator}`,
  ];
  const outputPath = env.GITHUB_OUTPUT;
  if (outputPath) appendFileSync(outputPath, `${lines.join("\n")}\n`);
  else console.log(lines.join("\n"));
  return 0;
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = strictOptions(
    {
      args: argv,
      allowPositionals: true,
      options: { "github-outputs": { type: "boolean" } },
    },
    USAGE,
  );
  const root = resolve(positionals[0] ?? ".");
  const pin = loadEvaluatorPin(root);
  if (!pin.ok) {
    console.error(`quint-evaluator: ${pin.failure.reason}`);
    return 2;
  }
  if (values["github-outputs"] === true)
    return writeGitHubOutputs(pin.value, process.env);

  const triple = supportedTriple();
  if (!triple.ok) {
    console.error(`quint-evaluator: ${triple.failure.reason}`);
    return 2;
  }
  const digests = pin.value.targets[triple.value];
  const ensured = await ensureQuintEvaluator({
    spec: {
      version: pin.value.evaluator,
      triple: triple.value,
      archiveSha256: digests.archiveSha256,
      binarySha256: digests.binarySha256,
    },
    apalacheVersion: pin.value.apalache,
    env: process.env,
  });
  if (!ensured.ok) {
    console.error(
      `quint-evaluator: ${ensured.failure.reason} (cache=${cacheStateOf(process.env)})`,
    );
    return ensured.failure.code === "config" ? 2 : 1;
  }
  const r = ensured.value;
  console.log(
    r.fetched
      ? `quint-evaluator: fetched ${r.version} from ${r.url} to ${r.executablePath} (cache=${r.cacheState}, fetches=1)`
      : `quint-evaluator: cached ${r.version} at ${r.executablePath} (cache=${r.cacheState}, fetches=0)`,
  );
  return 0;
}

if (import.meta.main) cli(() => main(process.argv.slice(2)));
