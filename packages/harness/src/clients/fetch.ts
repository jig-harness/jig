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
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { antigravityVersionProblem } from "../antigravity.ts";
import { hexOf } from "../digest.ts";
import { programDigest } from "../installed.ts";
import { errorName, ok, type Outcome, refuse } from "../refusal.ts";
import { type Fields, fields, parseJson } from "../shape.ts";
import { now } from "../time.ts";
import type { ToolId } from "../tools.ts";
import {
  CLIENT_METADATA_SCHEMA,
  CLIENT_VERSION_RE,
  STAGING_PREFIX,
  toolStagingDir,
  toolVersionsDir,
  type VerificationRecord,
  type VersionMetadata,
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

const MAX_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 300_000;
const LOOPBACK = /^(?:127\.0\.0\.1|localhost|\[::1\])$/;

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

export interface FetchedCandidate {
  readonly tool: ToolId;
  readonly version: string;
  readonly dir: string;
  readonly program: string;
  readonly programDigest: string;
  readonly verification: VerificationRecord;
  readonly installedAtMs: number;
}

/** Validates a download URL is HTTPS (or loopback only when tests explicitly allow it). */
function validateUrl(
  raw: string,
  allowLoopback: boolean,
  requiredHost?: string,
): Outcome<URL> {
  if (!URL.canParse(raw))
    return refuse("authority-unverified", `invalid publisher URL: ${raw}`);
  const parsed = new URL(raw);
  const isLoopback =
    allowLoopback &&
    parsed.protocol === "http:" &&
    LOOPBACK.test(parsed.hostname);
  if (parsed.protocol !== "https:" && !isLoopback)
    return refuse(
      "authority-unverified",
      `refusing non-HTTPS publisher URL: ${raw}`,
    );
  if (
    requiredHost !== undefined &&
    !isLoopback &&
    parsed.hostname !== requiredHost
  )
    return refuse(
      "authority-unverified",
      `unexpected download host ${parsed.hostname}; expected ${requiredHost}`,
    );
  return ok(parsed);
}

/** Fetches a small metadata or signature payload into memory with size and time bounds. */
async function fetchBytes(
  rawUrl: string,
  allowLoopback: boolean,
  timeoutMs: number,
  what: string,
): Promise<Outcome<Buffer>> {
  const url = validateUrl(rawUrl, allowLoopback);
  if (!url.ok) return url;
  try {
    const response = await fetch(url.value, {
      headers: { "user-agent": "jig-harness-client-updater" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok)
      return refuse(
        "dependency-unavailable",
        `failed to fetch ${what} (HTTP ${response.status})`,
      );
    const reader = response.body?.getReader();
    if (reader === undefined)
      return refuse("dependency-unavailable", `${what} response had no body`);
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_TEXT_BYTES) {
        await reader.cancel();
        return refuse(
          "authority-unverified",
          `${what} exceeded ${MAX_TEXT_BYTES} bytes`,
        );
      }
      chunks.push(value);
    }
    return ok(Buffer.concat(chunks));
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `failed to fetch ${what} (${errorName(error)})`,
    );
  }
}

/** Copies a fetch response body stream into an already-opened file descriptor. */
async function writeResponseStream(
  reader: {
    read(): Promise<{ done: boolean; value?: Uint8Array }>;
    cancel(): Promise<unknown>;
  },
  fd: number,
  what: string,
): Promise<Outcome<number>> {
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done || value === undefined) return ok(total);
    total += value.byteLength;
    if (total > MAX_DOWNLOAD_BYTES) {
      await reader.cancel();
      return refuse(
        "authority-unverified",
        `${what} exceeded maximum download size`,
      );
    }
    let written = 0;
    while (written < value.byteLength)
      written += writeSync(fd, value, written, value.byteLength - written);
  }
}

/** Streams a binary or archive directly to `destPath`, verifying declared content-length when sent. */
async function streamDownload(
  rawUrl: string,
  destPath: string,
  allowLoopback: boolean,
  timeoutMs: number,
  what: string,
  requiredHost?: string,
): Promise<Outcome<number>> {
  const url = validateUrl(rawUrl, allowLoopback, requiredHost);
  if (!url.ok) return url;
  let fd: number | undefined;
  try {
    const response = await fetch(url.value, {
      headers: { "user-agent": "jig-harness-client-updater" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok)
      return refuse(
        "dependency-unavailable",
        `failed to download ${what} (HTTP ${response.status})`,
      );
    const declared = response.headers.get("content-length");
    const expectedLen =
      declared !== null && /^\d+$/.test(declared)
        ? Number(declared)
        : undefined;
    if (expectedLen !== undefined && expectedLen > MAX_DOWNLOAD_BYTES)
      return refuse(
        "authority-unverified",
        `${what} exceeds maximum size (${expectedLen} bytes)`,
      );
    const reader = response.body?.getReader();
    if (reader === undefined)
      return refuse("dependency-unavailable", `${what} download had no body`);
    fd = openSync(destPath, "wx", 0o600);
    const written = await writeResponseStream(reader, fd, what);
    if (!written.ok) return written;
    if (expectedLen !== undefined && written.value !== expectedLen)
      return refuse(
        "dependency-unavailable",
        `truncated download for ${what} (${written.value} of ${expectedLen} bytes)`,
      );
    fsyncSync(fd);
    return ok(written.value);
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `interrupted download for ${what} (${errorName(error)})`,
    );
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function syncPath(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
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
  const versionsRoot = toolVersionsDir(home, tool);
  mkdirSync(versionsRoot, { recursive: true, mode: 0o755 });
  const canonical = join(versionsRoot, version);
  const shortHex = hexOf(digest.value).slice(0, 12);
  const targetDir = existsSync(canonical)
    ? `${canonical}-${shortHex}`
    : canonical;
  const installedAtMs = now();
  const finalProgram = join(targetDir, relativeProgram);
  if (existsSync(targetDir)) {
    const existingDigest = programDigest(finalProgram, tool);
    if (existingDigest.ok && existingDigest.value === digest.value) {
      return ok({
        tool,
        version,
        dir: targetDir,
        program: finalProgram,
        programDigest: digest.value,
        verification,
        installedAtMs,
      });
    }
    return refuse(
      "dependency-unavailable",
      `versioned directory ${targetDir} already exists with different bytes`,
    );
  }
  const metadata: VersionMetadata = {
    schema: CLIENT_METADATA_SCHEMA,
    tool,
    version,
    dir: targetDir,
    program: finalProgram,
    programDigest: digest.value,
    installedAtMs,
    verification,
  };
  const metaPath = join(stagedContentDir, "metadata.json");
  writeFileSync(metaPath, `${JSON.stringify(metadata, null, 2)}\n`, {
    mode: 0o444,
  });
  syncPath(metaPath);
  syncPath(stagedProgram);
  renameSync(stagedContentDir, targetDir);
  syncPath(versionsRoot);
  return ok({
    tool,
    version,
    dir: targetDir,
    program: finalProgram,
    programDigest: digest.value,
    verification,
    installedAtMs,
  });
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
): Promise<Outcome<ClaudeManifestInfo>> {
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
  if (!manifestBytes.ok) return manifestBytes;
  const sigBytes = await fetchBytes(
    `${base}/${version}/manifest.json.sig`,
    allowLoopback,
    timeoutMs,
    "Claude Code manifest.json.sig signature",
  );
  if (!sigBytes.ok)
    return refuse(
      "authority-unverified",
      `Claude Code release ${version} lacks a publisher OpenPGP signature (${sigBytes.reason})`,
    );
  const keyBytes = await fetchBytes(
    keyUrl,
    allowLoopback,
    timeoutMs,
    "Claude Code OpenPGP signing key",
  );
  if (!keyBytes.ok) return keyBytes;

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
  if (!gpgOk.ok) return gpgOk;

  return parseClaudeManifestEntry(manifestBytes.value, version, plat);
}

/** Fetches and verifies a Claude Code release (GPG-signed manifest.json + SHA-256 binary). */
async function fetchClaudeCode(
  req: FetchCandidateRequest,
  staged: string,
  platform: string,
  allowLoopback: boolean,
  timeoutMs: number,
): Promise<Outcome<FetchedCandidate>> {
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
  if (!dl.ok) return dl;
  const checked = verifyChecksum(binPath, "sha256", checksum);
  if (!checked.ok) return checked;
  if (expectedSize !== undefined && statSync(binPath).size !== expectedSize)
    return refuse(
      "authority-unverified",
      `Claude Code binary size mismatch (expected ${expectedSize})`,
    );

  return publishVersionDir(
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
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(trimmed);
    if (match?.[2]?.trim() === assetName) return match[1]?.toLowerCase();
  }
  return undefined;
}

/** Ensures Codex helper binaries exist beside `codex` and are executable. */
function finalizeCodexLayout(extractedDir: string): Outcome<string> {
  const candidates = ["bin/codex", "codex"];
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
): Promise<Outcome<ResolvedCodexRelease>> {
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
  if (!assets.ok) return assets;
  const archiveName = `codex-package-${triple}.tar.gz`;
  const archiveAsset = assets.value.find((a) => a.name === archiveName);
  const sumsAsset = assets.value.find(
    (a) => a.name === "codex-package_SHA256SUMS",
  );
  if (archiveAsset === undefined)
    return refuse(
      "dependency-unavailable",
      `Codex release ${version} has no ${archiveName} asset`,
    );
  if (sumsAsset === undefined)
    return refuse(
      "authority-unverified",
      `Codex release ${version} lacks codex-package_SHA256SUMS; refusing unverified download`,
    );
  const sumsBytes = await fetchBytes(
    sumsAsset.browserDownloadUrl,
    allowLoopback,
    timeoutMs,
    "codex-package_SHA256SUMS",
  );
  if (!sumsBytes.ok) return sumsBytes;
  const expectedHex = parseSha256Sums(
    sumsBytes.value.toString("utf8"),
    archiveName,
  );
  if (expectedHex === undefined)
    return refuse(
      "authority-unverified",
      `codex-package_SHA256SUMS has no entry for ${archiveName}`,
    );
  if (
    archiveAsset.digest !== undefined &&
    archiveAsset.digest.toLowerCase() !== `sha256:${expectedHex}`
  )
    return refuse(
      "authority-unverified",
      "Codex release asset digest disagrees with codex-package_SHA256SUMS",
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
): Promise<Outcome<FetchedCandidate>> {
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
  );
  if (!dl.ok) return dl;
  const checked = verifyChecksum(archivePath, "sha256", expectedHex);
  if (!checked.ok) return checked;

  const sig = await maybeVerifyCodexSigstore(
    sigAsset,
    archiveName,
    archivePath,
    staged,
    allowLoopback,
    timeoutMs,
    req.sources?.cosignBin,
  );
  if (!sig.ok) return sig;

  const contentDir = join(staged, "content");
  const extracted = safeExtractTarGz(archivePath, contentDir);
  if (!extracted.ok) return extracted;
  const rel = finalizeCodexLayout(contentDir);
  if (!rel.ok) return rel;

  return publishVersionDir(req.home, "codex", version, contentDir, rel.value, {
    algorithm: "sha256",
    checksum: checked.value,
    source: sumsAsset.browserDownloadUrl,
    signatureVerified: sig.value,
    signatureKind: sig.value ? "sigstore" : "none",
  });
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
  Outcome<{
    readonly version: string;
    readonly url: string;
    readonly sha512: string | undefined;
  }>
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
    return refuse("version-incompatible", verProblem);
  if (requestedVersion !== undefined && requestedVersion !== version)
    return refuse(
      "dependency-unavailable",
      `Antigravity publisher advertises ${version}, not requested ${requestedVersion}`,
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
): Promise<Outcome<FetchedCandidate>> {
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
    DEFAULT_SOURCES.antigravityAllowedDownloadHost,
  );
  if (!dl.ok) return dl;
  const checked = verifyChecksum(payloadPath, "sha512", sha512);
  if (!checked.ok) return checked;

  const contentDir = join(staged, "content");
  const unpacked = unpackAntigravityPayload(
    payloadPath,
    isArchive,
    staged,
    contentDir,
  );
  if (!unpacked.ok) return unpacked;

  return publishVersionDir(
    req.home,
    "antigravity",
    version,
    contentDir,
    "agy",
    {
      algorithm: "sha512",
      checksum: checked.value,
      source: manifestUrl,
      signatureVerified: false,
      signatureKind: "none",
    },
  );
}

/**
 * Fetches and verifies the latest (or requested) publisher release for `req.tool`
 * into a new immutable versioned folder under `<home>/harness/clients/<tool>/versions/`.
 */
export async function fetchClientCandidate(
  req: FetchCandidateRequest,
): Promise<Outcome<FetchedCandidate>> {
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
    if (req.tool === "codex")
      return await fetchCodex(req, staged, platform, allowLoopback, timeoutMs);
    return await fetchAntigravity(
      req,
      staged,
      platform,
      allowLoopback,
      timeoutMs,
    );
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
}
