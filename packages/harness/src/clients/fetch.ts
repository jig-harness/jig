// Scope: publisher fetchers for Claude Code, Codex and Antigravity. Every
// candidate is streamed into a private `.staging-*` directory, verified
// against its publisher's checksum and signature before leaving staging, and
// atomically published into a new immutable versioned folder without ever
// modifying the version currently in use.
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { swallow } from "../../../../plugin/shared/errors.ts";
import { antigravityVersionProblem } from "../antigravity.ts";
import { hexOf } from "../digest.ts";
import { programDigest } from "../installed.ts";
import { ok, type Outcome, type Refusal, refuse } from "../refusal.ts";
import { type Fields, fields, parseJson } from "../shape.ts";
import { now } from "../time.ts";
import { isolatedTool, type ToolId } from "../tools.ts";
import { fetchBytes, streamDownload } from "./http.ts";
import { helperDigestsOf } from "./state.ts";
import {
  CLIENT_METADATA_SCHEMA,
  CLIENT_VERSION_RE,
  isCodexTool,
  type HelperDigest,
  METADATA_FILE,
  STAGING_PREFIX,
  toolStagingDir,
  toolVersionsDir,
  type VerificationRecord,
  type VersionMetadata,
  versionMetadataRecord,
} from "./types.ts";
import {
  safeExtractTarGz,
  verifyChecksum,
  verifyGpgSignature,
  verifySigstoreBundle,
} from "./verify-download.ts";

/** Official Anthropic OpenPGP release signing key fingerprint. */
const CLAUDE_KEY_FINGERPRINT = "31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE";

const DEFAULT_SOURCES = {
  claudeBaseUrl: "https://downloads.claude.ai/claude-code-releases",
  claudeKeyUrl: "https://downloads.claude.ai/keys/claude-code.asc",
  claudeKeyFingerprint: CLAUDE_KEY_FINGERPRINT,
  codexApiBaseUrl: "https://api.github.com",
  codexOidcIssuer: "https://token.actions.githubusercontent.com",
  codexIdentityRegexp: "^https://github\\.com/openai/codex/",
  antigravityBaseUrl:
    "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app",
  antigravityAllowedDownloadHost: "storage.googleapis.com",
} as const;

const FETCH_TIMEOUT_MS = 300_000;
const CODEX_ALLOWED_HOSTS = [
  "api.github.com",
  "github.com",
  ".githubusercontent.com",
] as const;

type FetchCandidateOutcome =
  | { readonly ok: true; readonly value: FetchedCandidate }
  | (Refusal & { readonly version?: string | undefined });

const withVersion = <T>(
  outcome: Outcome<T>,
  version: string,
):
  | { readonly ok: true; readonly value: T }
  | (Refusal & { readonly version: string }) =>
  outcome.ok ? outcome : { ...outcome, version };

export interface PublisherSources {
  readonly claudeBaseUrl?: string;
  readonly claudeKeyUrl?: string;
  readonly claudeKeyFingerprint?: string;
  readonly codexApiBaseUrl?: string;
  readonly antigravityBaseUrl?: string;
  readonly cosignBin?: string;
}

export interface FetchCandidateRequest {
  readonly tool: ToolId;
  readonly home: string;
  readonly platform?: string | undefined;
  readonly requestedVersion?: string | undefined;
  readonly allowLoopbackSource?: boolean | undefined;
  readonly sources?: PublisherSources | undefined;
  readonly timeoutMs?: number | undefined;
}

interface FetchedCandidate {
  readonly tool: ToolId;
  readonly version: string;
  readonly dir: string;
  readonly program: string;
  readonly programDigest: string;
  readonly helperDigests?: readonly HelperDigest[] | undefined;
  readonly verification: VerificationRecord;
  readonly installedAtMs: number;
}

function syncPath(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Checks that `existingDir` matches the staged main executable AND every helper binary byte-for-byte. */
function matchesStagedExecutables(
  existingDir: string,
  stagedContentDir: string,
  relativeProgram: string,
  tool: ToolId,
): boolean {
  const relBinDir = dirname(relativeProgram);
  const relPaths = [
    relativeProgram,
    ...(isolatedTool(tool)?.helpers ?? []).map((helper) =>
      relBinDir === "." ? helper : join(relBinDir, helper),
    ),
  ];
  for (const rel of relPaths) {
    const stagedFile = join(stagedContentDir, rel);
    const existingFile = join(existingDir, rel);
    if (!existsSync(existingFile) || !lstatSync(existingFile).isFile())
      return false;
    const stagedDigest = programDigest(stagedFile, tool);
    const existingDigest = programDigest(existingFile, tool);
    if (
      !stagedDigest.ok ||
      !existingDigest.ok ||
      stagedDigest.value !== existingDigest.value
    )
      return false;
  }
  return true;
}

/** Confirms `existingDir/metadata.json` is valid and matches the candidate being published. */
function matchesExistingMetadata(
  existingDir: string,
  tool: ToolId,
  version: string,
  relativeProgram: string,
  expectedDigest: string,
): boolean {
  const metaPath = join(existingDir, METADATA_FILE);
  if (!existsSync(metaPath) || !lstatSync(metaPath).isFile()) return false;
  let body: string;
  try {
    body = readFileSync(metaPath, "utf8");
  } catch (error) {
    swallow(error, "unreadable existing metadata prevents directory reuse");
    return false;
  }
  const parsed = parseJson(
    body,
    versionMetadataRecord,
    "client version metadata",
  );
  if (!parsed.ok) return false;
  return (
    parsed.value.tool === tool &&
    parsed.value.version === version &&
    parsed.value.dir === existingDir &&
    parsed.value.program === join(existingDir, relativeProgram) &&
    parsed.value.programDigest === expectedDigest
  );
}

function buildCandidateResult(
  tool: ToolId,
  version: string,
  dir: string,
  relativeProgram: string,
  programDigestValue: string,
  helperDigests: readonly HelperDigest[] | undefined,
  verification: VerificationRecord,
  installedAtMs: number,
): FetchedCandidate {
  return {
    tool,
    version,
    dir,
    program: join(dir, relativeProgram),
    programDigest: programDigestValue,
    ...(helperDigests === undefined ? {} : { helperDigests }),
    verification,
    installedAtMs,
  };
}

/** Publishes a staged candidate directory atomically into a new immutable versioned folder. */
function publishVersionDir(
  home: string,
  tool: ToolId,
  version: string,
  stagedContentDir: string,
  relativeProgram: string,
  verification: VerificationRecord,
): Outcome<FetchedCandidate> {
  const stagedProgram = join(stagedContentDir, relativeProgram);
  if (!existsSync(stagedProgram) || !lstatSync(stagedProgram).isFile())
    return refuse(
      "authority-unverified",
      `staged ${tool} candidate is missing ${relativeProgram}`,
    );
  chmodSync(stagedProgram, 0o555);
  const digest = programDigest(stagedProgram, tool);
  if (!digest.ok) return digest;
  const helpers = helperDigestsOf(stagedProgram, tool);
  if (!helpers.ok) return helpers;
  const helperDigests = helpers.value.length > 0 ? helpers.value : undefined;
  const versionsRoot = toolVersionsDir(home, tool);
  mkdirSync(versionsRoot, { recursive: true, mode: 0o755 });
  const canonical = join(versionsRoot, version);
  const installedAtMs = now();
  const makeCandidate = (dir: string) =>
    buildCandidateResult(
      tool,
      version,
      dir,
      relativeProgram,
      digest.value,
      helperDigests,
      verification,
      installedAtMs,
    );
  if (
    existsSync(canonical) &&
    matchesStagedExecutables(
      canonical,
      stagedContentDir,
      relativeProgram,
      tool,
    ) &&
    matchesExistingMetadata(
      canonical,
      tool,
      version,
      relativeProgram,
      digest.value,
    )
  )
    return ok(makeCandidate(canonical));
  const shortHex = hexOf(digest.value).slice(0, 12);
  const targetDir = existsSync(canonical)
    ? `${canonical}-${shortHex}`
    : canonical;
  if (existsSync(targetDir)) {
    return matchesStagedExecutables(
      targetDir,
      stagedContentDir,
      relativeProgram,
      tool,
    ) &&
      matchesExistingMetadata(
        targetDir,
        tool,
        version,
        relativeProgram,
        digest.value,
      )
      ? ok(makeCandidate(targetDir))
      : refuse(
          "dependency-unavailable",
          `versioned directory ${targetDir} already exists with different bytes or metadata`,
        );
  }
  const candidate = makeCandidate(targetDir);
  const metadata: VersionMetadata = {
    schema: CLIENT_METADATA_SCHEMA,
    tool,
    version,
    dir: candidate.dir,
    program: candidate.program,
    programDigest: candidate.programDigest,
    installedAtMs,
    ...(helperDigests === undefined ? {} : { helperDigests }),
    verification,
  };
  const metaPath = join(stagedContentDir, METADATA_FILE);
  writeFileSync(metaPath, `${JSON.stringify(metadata, null, 2)}\n`, {
    mode: 0o444,
  });
  syncPath(metaPath);
  syncPath(stagedProgram);
  renameSync(stagedContentDir, targetDir);
  syncPath(versionsRoot);
  return ok(candidate);
}

function claudePlatformKey(platform: string): Outcome<string> {
  const map: Readonly<Record<string, string>> = {
    "linux-x64": "linux-x64",
    "linux-arm64": "linux-arm64",
    "darwin-x64": "darwin-x64",
    "darwin-arm64": "darwin-arm64",
  };
  const matched = map[platform];
  return matched === undefined
    ? refuse("outside-scope", `unsupported Claude Code platform: ${platform}`)
    : ok(matched);
}

interface ClaudeManifestInfo {
  readonly version: string;
  readonly checksum: string | undefined;
  readonly binaryName: string;
  readonly expectedSize: number | undefined;
}

/** Parses the platform entry from a verified Claude Code `manifest.json`. */
function parseClaudeManifestEntry(
  manifestBytes: Buffer,
  version: string,
  plat: string,
): Outcome<ClaudeManifestInfo> {
  const parsed = parseJson(manifestBytes.toString("utf8"), fields, "manifest");
  if (!parsed.ok)
    return refuse("authority-unverified", "Claude Code manifest is not JSON");
  const platforms = fields(parsed.value.platforms, "platforms");
  const entry = platforms.ok ? fields(platforms.value[plat], plat) : undefined;
  const checksum =
    entry?.ok && typeof entry.value.checksum === "string"
      ? entry.value.checksum
      : undefined;
  const binaryName =
    entry?.ok && typeof entry.value.binary === "string"
      ? entry.value.binary
      : "claude";
  if (!/^[a-z0-9._-]+$/i.test(binaryName))
    return refuse("authority-unverified", "unsafe binary name in manifest");
  const expectedSize =
    entry?.ok && typeof entry.value.size === "number"
      ? entry.value.size
      : undefined;
  return ok({ version, checksum, binaryName, expectedSize });
}

/** Downloads and GPG-verifies a Claude Code release manifest. */
async function resolveClaudeManifest(
  base: string,
  keyUrl: string,
  keyFpr: string,
  requestedVersion: string | undefined,
  plat: string,
  staged: string,
  allowLoopback: boolean,
  timeoutMs: number,
): Promise<
  | { readonly ok: true; readonly value: ClaudeManifestInfo }
  | (Refusal & { readonly version?: string | undefined })
> {
  let version = requestedVersion;
  if (version === undefined) {
    const latest = await fetchBytes(
      `${base}/latest`,
      allowLoopback,
      timeoutMs,
      "Claude Code latest version",
    );
    if (!latest.ok) return latest;
    version = latest.value.toString("utf8").trim();
  }
  if (!CLIENT_VERSION_RE.test(version))
    return refuse(
      "authority-unverified",
      `unexpected Claude Code version string: ${version}`,
    );
  const manifestBytes = await fetchBytes(
    `${base}/${version}/manifest.json`,
    allowLoopback,
    timeoutMs,
    "Claude Code manifest.json",
  );
  if (!manifestBytes.ok) return withVersion(manifestBytes, version);
  const sigBytes = await fetchBytes(
    `${base}/${version}/manifest.json.sig`,
    allowLoopback,
    timeoutMs,
    "Claude Code manifest.json.sig signature",
  );
  if (!sigBytes.ok)
    return withVersion(
      refuse(
        "authority-unverified",
        `Claude Code release ${version} lacks a publisher OpenPGP signature (${sigBytes.reason})`,
      ),
      version,
    );
  const keyBytes = await fetchBytes(
    keyUrl,
    allowLoopback,
    timeoutMs,
    "Claude Code OpenPGP signing key",
  );
  if (!keyBytes.ok) return withVersion(keyBytes, version);

  const manifestFile = join(staged, "manifest.json");
  const sigFile = join(staged, "manifest.json.sig");
  writeFileSync(manifestFile, manifestBytes.value, { mode: 0o600 });
  writeFileSync(sigFile, sigBytes.value, { mode: 0o600 });
  const gpgOk = verifyGpgSignature(
    manifestFile,
    sigFile,
    keyBytes.value,
    keyFpr,
  );
  if (!gpgOk.ok) return withVersion(gpgOk, version);

  return withVersion(
    parseClaudeManifestEntry(manifestBytes.value, version, plat),
    version,
  );
}

/** Fetches and verifies a Claude Code release (GPG-signed manifest.json + SHA-256 binary). */
async function fetchClaudeCode(
  req: FetchCandidateRequest,
  staged: string,
  platform: string,
  allowLoopback: boolean,
  timeoutMs: number,
): Promise<FetchCandidateOutcome> {
  const plat = claudePlatformKey(platform);
  if (!plat.ok) return plat;
  const base = (
    req.sources?.claudeBaseUrl ?? DEFAULT_SOURCES.claudeBaseUrl
  ).replace(/\/$/, "");
  const info = await resolveClaudeManifest(
    base,
    req.sources?.claudeKeyUrl ?? DEFAULT_SOURCES.claudeKeyUrl,
    req.sources?.claudeKeyFingerprint ?? DEFAULT_SOURCES.claudeKeyFingerprint,
    req.requestedVersion,
    plat.value,
    staged,
    allowLoopback,
    timeoutMs,
  );
  if (!info.ok) return info;

  const { version, checksum, binaryName, expectedSize } = info.value;
  const contentDir = join(staged, "content");
  mkdirSync(contentDir, { recursive: true, mode: 0o755 });
  const binPath = join(contentDir, binaryName);
  const dl = await streamDownload(
    `${base}/${version}/${plat.value}/${binaryName}`,
    binPath,
    allowLoopback,
    timeoutMs,
    `Claude Code ${version}`,
  );
  if (!dl.ok) return withVersion(dl, version);
  const checked = verifyChecksum(binPath, "sha256", checksum);
  if (!checked.ok) return withVersion(checked, version);
  if (expectedSize !== undefined && statSync(binPath).size !== expectedSize)
    return withVersion(
      refuse(
        "authority-unverified",
        `Claude Code binary size mismatch (expected ${expectedSize})`,
      ),
      version,
    );

  return withVersion(
    publishVersionDir(
      req.home,
      "claude-code",
      version,
      contentDir,
      binaryName,
      {
        algorithm: "sha256",
        checksum: checked.value,
        source: `${base}/${version}/manifest.json`,
        signatureVerified: true,
        signatureKind: "gpg",
      },
    ),
    version,
  );
}

function codexTargetTriple(platform: string): Outcome<string> {
  const map: Readonly<Record<string, string>> = {
    "linux-x64": "x86_64-unknown-linux-musl",
    "linux-arm64": "aarch64-unknown-linux-musl",
    "darwin-x64": "x86_64-apple-darwin",
    "darwin-arm64": "aarch64-apple-darwin",
  };
  const matched = map[platform];
  return matched === undefined
    ? refuse("outside-scope", `unsupported Codex platform: ${platform}`)
    : ok(matched);
}

interface GithubAsset {
  readonly name: string;
  readonly browserDownloadUrl: string;
  readonly digest?: string;
}

function readGithubAssets(raw: unknown): Outcome<readonly GithubAsset[]> {
  if (!Array.isArray(raw))
    return refuse(
      "authority-unverified",
      "Codex release metadata has no assets",
    );
  const out: GithubAsset[] = [];
  for (const item of raw) {
    const obj = fields(item, "asset");
    if (!obj.ok) continue;
    const name = obj.value.name;
    const url = obj.value.browser_download_url;
    const digest = obj.value.digest;
    if (typeof name === "string" && typeof url === "string") {
      out.push({
        name,
        browserDownloadUrl: url,
        ...(typeof digest === "string" ? { digest } : {}),
      });
    }
  }
  return ok(out);
}

/** Parses `codex-package_SHA256SUMS` and returns the hex digest for `assetName`. */
function parseSha256Sums(text: string, assetName: string): string | undefined {
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length < 66) continue;
    const hex = trimmed.slice(0, 64);
    if (!/^[0-9a-fA-F]{64}$/.test(hex)) continue;
    const rest = trimmed.slice(64);
    if (!/^\s/.test(rest)) continue;
    const name = rest.trimStart().replace(/^\*/, "");
    if (name === assetName) return hex.toLowerCase();
  }
  return undefined;
}

/** Ensures Codex helper binaries exist beside the Codex executable and are executable. */
function finalizeCodexLayout(extractedDir: string): Outcome<string> {
  const candidates = ["bin/codex", basename("bin/codex")];
  const rel = candidates.find((p) => existsSync(join(extractedDir, p)));
  if (rel === undefined)
    return refuse(
      "authority-unverified",
      "Codex archive does not contain a codex executable",
    );
  const binDir = dirname(join(extractedDir, rel));
  for (const helper of ["codex-code-mode-host", "codex-exec-server"]) {
    const helperPath = join(binDir, helper);
    if (!existsSync(helperPath) || !lstatSync(helperPath).isFile())
      return refuse(
        "authority-unverified",
        `Codex archive is missing required helper ${helper}`,
      );
    chmodSync(helperPath, 0o555);
  }
  return ok(rel);
}

interface ResolvedCodexRelease {
  readonly version: string;
  readonly archiveName: string;
  readonly archiveAsset: GithubAsset;
  readonly sumsAsset: GithubAsset;
  readonly sigAsset: GithubAsset | undefined;
  readonly expectedHex: string;
}

/** Resolves Codex release metadata and parses `codex-package_SHA256SUMS`. */
async function resolveCodexRelease(
  req: FetchCandidateRequest,
  triple: string,
  allowLoopback: boolean,
  timeoutMs: number,
): Promise<
  | { readonly ok: true; readonly value: ResolvedCodexRelease }
  | (Refusal & { readonly version?: string | undefined })
> {
  const apiBase = (
    req.sources?.codexApiBaseUrl ?? DEFAULT_SOURCES.codexApiBaseUrl
  ).replace(/\/$/, "");
  const metaUrl =
    req.requestedVersion === undefined
      ? `${apiBase}/repos/openai/codex/releases/latest`
      : `${apiBase}/repos/openai/codex/releases/tags/rust-v${req.requestedVersion}`;
  const metaBytes = await fetchBytes(
    metaUrl,
    allowLoopback,
    timeoutMs,
    "Codex release metadata",
    CODEX_ALLOWED_HOSTS,
  );
  if (!metaBytes.ok) return metaBytes;
  const parsed = parseJson(metaBytes.value.toString("utf8"), fields, "release");
  if (!parsed.ok)
    return refuse("authority-unverified", "Codex release metadata is not JSON");
  const tag =
    typeof parsed.value.tag_name === "string" ? parsed.value.tag_name : "";
  const version = tag.replace(/^rust-v/, "").replace(/^v/, "");
  if (!CLIENT_VERSION_RE.test(version))
    return refuse(
      "authority-unverified",
      `unexpected Codex release tag: ${tag}`,
    );
  const assets = readGithubAssets(parsed.value.assets);
  if (!assets.ok) return withVersion(assets, version);
  const archiveName = `codex-package-${triple}.tar.gz`;
  const archiveAsset = assets.value.find((a) => a.name === archiveName);
  const sumsAsset = assets.value.find(
    (a) => a.name === "codex-package_SHA256SUMS",
  );
  if (archiveAsset === undefined)
    return withVersion(
      refuse(
        "dependency-unavailable",
        `Codex release ${version} has no ${archiveName} asset`,
      ),
      version,
    );
  if (sumsAsset === undefined)
    return withVersion(
      refuse(
        "authority-unverified",
        `Codex release ${version} lacks codex-package_SHA256SUMS; refusing unverified download`,
      ),
      version,
    );
  const sumsBytes = await fetchBytes(
    sumsAsset.browserDownloadUrl,
    allowLoopback,
    timeoutMs,
    "codex-package_SHA256SUMS",
    CODEX_ALLOWED_HOSTS,
  );
  if (!sumsBytes.ok) return withVersion(sumsBytes, version);
  const expectedHex = parseSha256Sums(
    sumsBytes.value.toString("utf8"),
    archiveName,
  );
  if (expectedHex === undefined)
    return withVersion(
      refuse(
        "authority-unverified",
        `codex-package_SHA256SUMS has no entry for ${archiveName}`,
      ),
      version,
    );
  if (
    archiveAsset.digest !== undefined &&
    archiveAsset.digest.toLowerCase() !== `sha256:${expectedHex}`
  )
    return withVersion(
      refuse(
        "authority-unverified",
        "Codex release asset digest disagrees with codex-package_SHA256SUMS",
      ),
      version,
    );
  const sigAsset = assets.value.find(
    (a) => a.name === `${archiveName}.sigstore`,
  );
  return ok({
    version,
    archiveName,
    archiveAsset,
    sumsAsset,
    sigAsset,
    expectedHex,
  });
}

/** Verifies an optional Codex Sigstore bundle when published alongside the archive. */
async function maybeVerifyCodexSigstore(
  sigAsset: GithubAsset | undefined,
  archiveName: string,
  archivePath: string,
  staged: string,
  allowLoopback: boolean,
  timeoutMs: number,
  cosignBin: string | undefined,
): Promise<Outcome<boolean>> {
  if (sigAsset === undefined) return ok(false);
  const bundleBytes = await fetchBytes(
    sigAsset.browserDownloadUrl,
    allowLoopback,
    timeoutMs,
    `${archiveName}.sigstore`,
    CODEX_ALLOWED_HOSTS,
  );
  if (!bundleBytes.ok) return bundleBytes;
  const bundlePath = join(staged, `${archiveName}.sigstore`);
  writeFileSync(bundlePath, bundleBytes.value, { mode: 0o600 });
  const sig = verifySigstoreBundle(
    archivePath,
    bundlePath,
    DEFAULT_SOURCES.codexIdentityRegexp,
    DEFAULT_SOURCES.codexOidcIssuer,
    cosignBin,
  );
  return sig.ok ? ok(sig.value.verified) : sig;
}

/** Fetches and verifies a Codex release (codex-package_SHA256SUMS + asset digest + optional Sigstore). */
async function fetchCodex(
  req: FetchCandidateRequest,
  staged: string,
  platform: string,
  allowLoopback: boolean,
  timeoutMs: number,
): Promise<FetchCandidateOutcome> {
  const triple = codexTargetTriple(platform);
  if (!triple.ok) return triple;
  const resolved = await resolveCodexRelease(
    req,
    triple.value,
    allowLoopback,
    timeoutMs,
  );
  if (!resolved.ok) return resolved;

  const {
    version,
    archiveName,
    archiveAsset,
    sumsAsset,
    sigAsset,
    expectedHex,
  } = resolved.value;
  const archivePath = join(staged, archiveName);
  const dl = await streamDownload(
    archiveAsset.browserDownloadUrl,
    archivePath,
    allowLoopback,
    timeoutMs,
    `Codex ${version}`,
    CODEX_ALLOWED_HOSTS,
  );
  if (!dl.ok) return withVersion(dl, version);
  const checked = verifyChecksum(archivePath, "sha256", expectedHex);
  if (!checked.ok) return withVersion(checked, version);

  const sig = await maybeVerifyCodexSigstore(
    sigAsset,
    archiveName,
    archivePath,
    staged,
    allowLoopback,
    timeoutMs,
    req.sources?.cosignBin,
  );
  if (!sig.ok) return withVersion(sig, version);

  const contentDir = join(staged, "content");
  const extracted = safeExtractTarGz(archivePath, contentDir);
  if (!extracted.ok) return withVersion(extracted, version);
  const rel = finalizeCodexLayout(contentDir);
  if (!rel.ok) return withVersion(rel, version);

  return withVersion(
    publishVersionDir(req.home, req.tool, version, contentDir, rel.value, {
      algorithm: "sha256",
      checksum: checked.value,
      source: sumsAsset.browserDownloadUrl,
      signatureVerified: sig.value,
      signatureKind: sig.value ? "sigstore" : "none",
    }),
    version,
  );
}

function antigravityPlatformKey(platform: string): Outcome<string> {
  const map: Readonly<Record<string, string>> = {
    "linux-x64": "linux_amd64",
    "linux-arm64": "linux_arm64",
    "darwin-x64": "darwin_amd64",
    "darwin-arm64": "darwin_arm64",
  };
  const matched = map[platform];
  return matched === undefined
    ? refuse("outside-scope", `unsupported Antigravity platform: ${platform}`)
    : ok(matched);
}

/** Unpacks a verified Antigravity archive (or raw binary) into `contentDir/agy`. */
function unpackAntigravityPayload(
  payloadPath: string,
  isArchive: boolean,
  staged: string,
  contentDir: string,
): Outcome<void> {
  mkdirSync(contentDir, { recursive: true, mode: 0o755 });
  if (!isArchive) {
    renameSync(payloadPath, join(contentDir, "agy"));
    return ok(undefined);
  }
  const unpackDir = join(staged, "unpack");
  const extracted = safeExtractTarGz(payloadPath, unpackDir);
  if (!extracted.ok) return extracted;
  const binName = existsSync(join(unpackDir, "antigravity"))
    ? "antigravity"
    : existsSync(join(unpackDir, "agy"))
      ? "agy"
      : undefined;
  if (binName === undefined)
    return refuse(
      "authority-unverified",
      "Antigravity archive does not contain an antigravity or agy executable",
    );
  renameSync(join(unpackDir, binName), join(contentDir, "agy"));
  return ok(undefined);
}

/** Fetches and validates the Antigravity platform manifest JSON. */
async function resolveAntigravityManifest(
  manifestUrl: string,
  requestedVersion: string | undefined,
  allowLoopback: boolean,
  timeoutMs: number,
): Promise<
  | {
      readonly ok: true;
      readonly value: {
        readonly version: string;
        readonly url: string;
        readonly sha512: string | undefined;
      };
    }
  | (Refusal & { readonly version?: string | undefined })
> {
  const manifestBytes = await fetchBytes(
    manifestUrl,
    allowLoopback,
    timeoutMs,
    "Antigravity release manifest",
  );
  if (!manifestBytes.ok) return manifestBytes;
  const parsed = parseJson(
    manifestBytes.value.toString("utf8"),
    fields,
    "antigravity manifest",
  );
  if (!parsed.ok)
    return refuse("authority-unverified", "Antigravity manifest is not JSON");
  const manifest: Fields = parsed.value;
  const version = typeof manifest.version === "string" ? manifest.version : "";
  const url = typeof manifest.url === "string" ? manifest.url : "";
  const sha512 =
    typeof manifest.sha512 === "string" ? manifest.sha512 : undefined;
  if (!CLIENT_VERSION_RE.test(version))
    return refuse(
      "authority-unverified",
      `unexpected Antigravity version: ${version}`,
    );
  const verProblem = antigravityVersionProblem(version);
  if (verProblem !== undefined)
    return withVersion(refuse("version-incompatible", verProblem), version);
  if (requestedVersion !== undefined && requestedVersion !== version)
    return withVersion(
      refuse(
        "dependency-unavailable",
        `Antigravity publisher advertises ${version}, not requested ${requestedVersion}`,
      ),
      version,
    );
  return ok({ version, url, sha512 });
}

/** Fetches and verifies an Antigravity CLI release (publisher HTTPS manifest + SHA-512 checksum). */
async function fetchAntigravity(
  req: FetchCandidateRequest,
  staged: string,
  platform: string,
  allowLoopback: boolean,
  timeoutMs: number,
): Promise<FetchCandidateOutcome> {
  const plat = antigravityPlatformKey(platform);
  if (!plat.ok) return plat;
  const base = (
    req.sources?.antigravityBaseUrl ?? DEFAULT_SOURCES.antigravityBaseUrl
  ).replace(/\/$/, "");
  const manifestUrl = `${base}/manifests/${plat.value}.json`;
  const manifest = await resolveAntigravityManifest(
    manifestUrl,
    req.requestedVersion,
    allowLoopback,
    timeoutMs,
  );
  if (!manifest.ok) return manifest;
  const { version, url, sha512 } = manifest.value;

  const isArchive = /\.tar\.gz(?:$|\?)/.test(url);
  const payloadPath = join(staged, isArchive ? "agy.tar.gz" : "agy.bin");
  const dl = await streamDownload(
    url,
    payloadPath,
    allowLoopback,
    timeoutMs,
    `Antigravity ${version}`,
    [DEFAULT_SOURCES.antigravityAllowedDownloadHost],
  );
  if (!dl.ok) return withVersion(dl, version);
  const checked = verifyChecksum(payloadPath, "sha512", sha512);
  if (!checked.ok) return withVersion(checked, version);

  const contentDir = join(staged, "content");
  const unpacked = unpackAntigravityPayload(
    payloadPath,
    isArchive,
    staged,
    contentDir,
  );
  if (!unpacked.ok) return withVersion(unpacked, version);

  return withVersion(
    publishVersionDir(req.home, "antigravity", version, contentDir, "agy", {
      algorithm: "sha512",
      checksum: checked.value,
      source: manifestUrl,
      signatureVerified: false,
      signatureKind: "none",
    }),
    version,
  );
}

/**
 * Fetches and verifies the latest (or requested) publisher release for `req.tool`
 * into a new immutable versioned folder under `<home>/harness/clients/<tool>/versions/`.
 */
export async function fetchClientCandidate(
  req: FetchCandidateRequest,
): Promise<FetchCandidateOutcome> {
  const platform = req.platform ?? `${process.platform}-${process.arch}`;
  const allowLoopback = req.allowLoopbackSource === true;
  const timeoutMs = req.timeoutMs ?? FETCH_TIMEOUT_MS;
  const stagingRoot = toolStagingDir(req.home, req.tool);
  mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });
  const staged = mkdtempSync(join(stagingRoot, STAGING_PREFIX));
  try {
    if (req.tool === "claude-code")
      return await fetchClaudeCode(
        req,
        staged,
        platform,
        allowLoopback,
        timeoutMs,
      );
    if (isCodexTool(req.tool))
      return await fetchCodex(req, staged, platform, allowLoopback, timeoutMs);
    if (req.tool === "antigravity")
      return await fetchAntigravity(
        req,
        staged,
        platform,
        allowLoopback,
        timeoutMs,
      );
    return refuse(
      "outside-scope",
      `self-update publisher fetcher for ${req.tool} is not yet configured`,
    );
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
}
