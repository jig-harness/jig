// Scope: fail-closed download integrity checks: streaming SHA-256 / SHA-512
// verification, detached OpenPGP signature verification against a pinned key
// fingerprint, optional Sigstore bundle verification via cosign, and safe
// tar.gz extraction that refuses path traversal, symlinks and hardlinks.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { errorName, ok, type Outcome, refuse } from "../refusal.ts";

const HEX_BY_ALGO = {
  sha256: /^[0-9a-f]{64}$/,
  sha512: /^[0-9a-f]{128}$/,
} as const;

export type ChecksumAlgorithm = keyof typeof HEX_BY_ALGO;

/** Streams `filePath` and computes its lowercase hex digest without buffering the whole file. */
function hashFile(
  filePath: string,
  algorithm: ChecksumAlgorithm,
): Outcome<string> {
  let fd: number;
  try {
    fd = openSync(filePath, "r");
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `cannot open downloaded file for ${algorithm} check (${errorName(error)})`,
    );
  }
  try {
    const hash = createHash(algorithm);
    const buffer = Buffer.allocUnsafe(1 << 20);
    for (;;) {
      const n = readSync(fd, buffer, 0, buffer.length, null);
      if (n === 0) break;
      hash.update(buffer.subarray(0, n));
    }
    return ok(hash.digest("hex"));
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `cannot hash downloaded file (${errorName(error)})`,
    );
  } finally {
    closeSync(fd);
  }
}

/** Verifies `filePath` matches `expectedHex`; refuses missing, malformed or mismatched checksums. */
export function verifyChecksum(
  filePath: string,
  algorithm: ChecksumAlgorithm,
  expectedHex: string | undefined,
): Outcome<string> {
  const normalized = expectedHex?.trim().toLowerCase() ?? "";
  if (!HEX_BY_ALGO[algorithm].test(normalized))
    return refuse(
      "authority-unverified",
      `publisher provided no valid ${algorithm} checksum; refusing unverified download`,
    );
  const actual = hashFile(filePath, algorithm);
  if (!actual.ok) return actual;
  if (actual.value !== normalized)
    return refuse(
      "authority-unverified",
      `downloaded file ${algorithm} checksum mismatch (expected ${normalized.slice(0, 12)}…, got ${actual.value.slice(0, 12)}…)`,
    );
  return ok(actual.value);
}

/** Extracts primary fingerprints from `gpg --with-colons --show-keys` output. */
function primaryFingerprints(colons: string): string[] {
  const fingerprints: string[] = [];
  let inPrimary = false;
  for (const line of colons.split("\n")) {
    const cols = line.split(":");
    if (cols[0] === "pub") inPrimary = true;
    else if (cols[0] === "sub") inPrimary = false;
    else if (cols[0] === "fpr" && inPrimary && cols[9])
      fingerprints.push(cols[9].toUpperCase());
  }
  return fingerprints;
}

/** Verifies a detached OpenPGP signature against a pinned primary key fingerprint in an isolated GNUPGHOME. */
export function verifyGpgSignature(
  filePath: string,
  sigPath: string,
  armoredPublicKey: Buffer,
  expectedFingerprint: string,
): Outcome<void> {
  const pinned = expectedFingerprint.replace(/\s+/g, "").toUpperCase();
  if (!/^[0-9A-F]{40}$/.test(pinned))
    return refuse(
      "invalid-request",
      "pinned OpenPGP fingerprint must be 40 hex characters",
    );
  const gpgHome = mkdtempSync(join(tmpdir(), "jig-gpg-verify-"));
  try {
    chmodSync(gpgHome, 0o700);
    const keyFile = join(gpgHome, "publisher.asc");
    writeFileSync(keyFile, armoredPublicKey, { mode: 0o600 });
    const env = { ...process.env, GNUPGHOME: gpgHome };
    const shown = spawnSync(
      "gpg",
      ["--batch", "--with-colons", "--show-keys", keyFile],
      { env, encoding: "utf8", timeout: 15_000 },
    );
    if (shown.error !== undefined || shown.status !== 0)
      return refuse(
        "dependency-unavailable",
        `gpg could not inspect the publisher signing key (${shown.error ? errorName(shown.error) : `exit ${shown.status}`})`,
      );
    const fprs = primaryFingerprints(shown.stdout ?? "");
    if (!fprs.includes(pinned))
      return refuse(
        "authority-unverified",
        `publisher signing key fingerprint does not match pinned ${pinned}`,
      );
    const imported = spawnSync("gpg", ["--batch", "--import", keyFile], {
      env,
      encoding: "utf8",
      timeout: 15_000,
    });
    if (imported.error !== undefined || imported.status !== 0)
      return refuse(
        "authority-unverified",
        "gpg could not import the pinned publisher signing key",
      );
    const verified = spawnSync(
      "gpg",
      ["--batch", "--status-fd", "1", "--verify", sigPath, filePath],
      { env, encoding: "utf8", timeout: 15_000 },
    );
    if (verified.error !== undefined || verified.status !== 0)
      return refuse(
        "authority-unverified",
        "publisher OpenPGP signature verification failed",
      );
    const validLine = (verified.stdout ?? "")
      .split("\n")
      .find((line) => line.startsWith("[GNUPG:] VALIDSIG "));
    const parts = validLine?.trim().split(/\s+/) ?? [];
    const primaryFpr = (parts[11] ?? parts[2] ?? "").toUpperCase();
    if (primaryFpr !== pinned)
      return refuse(
        "authority-unverified",
        `OpenPGP signature was not made by pinned key ${pinned}`,
      );
    return ok(undefined);
  } finally {
    rmSync(gpgHome, { recursive: true, force: true });
  }
}

export interface SigstoreResult {
  readonly verified: boolean;
  readonly unavailable: boolean;
}

/** Verifies a Sigstore bundle via `cosign` when installed; refuses an invalid signature. */
export function verifySigstoreBundle(
  filePath: string,
  bundlePath: string,
  identityRegexp: string,
  oidcIssuer: string,
  cosignBin = "cosign",
): Outcome<SigstoreResult> {
  const ran = spawnSync(
    cosignBin,
    [
      "verify-blob",
      "--bundle",
      bundlePath,
      "--certificate-identity-regexp",
      identityRegexp,
      "--certificate-oidc-issuer",
      oidcIssuer,
      filePath,
    ],
    { encoding: "utf8", timeout: 30_000 },
  );
  if (ran.error !== undefined && errorName(ran.error) === "ENOENT")
    return ok({ verified: false, unavailable: true });
  if (ran.error !== undefined || ran.status !== 0)
    return refuse(
      "authority-unverified",
      `publisher Sigstore bundle verification failed (${ran.error ? errorName(ran.error) : `exit ${ran.status}`})`,
    );
  return ok({ verified: true, unavailable: false });
}

/** Whether a tar archive entry path is safe to extract under a destination directory. */
function isSafeEntry(entry: string): boolean {
  if (entry === "" || isAbsolute(entry) || /[\0\r\n]/.test(entry)) return false;
  const segments = entry.split("/");
  return !segments.includes("..");
}

/** Rejects symlinks, hardlinks and special files in an extracted tree. */
function checkExtractedTree(dir: string): Outcome<void> {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink())
      return refuse(
        "authority-unverified",
        `downloaded archive contains a symlink (${name})`,
      );
    if (stat.isDirectory()) {
      const inner = checkExtractedTree(full);
      if (!inner.ok) return inner;
      continue;
    }
    if (!stat.isFile() || stat.nlink !== 1)
      return refuse(
        "authority-unverified",
        `downloaded archive contains an unsafe entry (${name})`,
      );
  }
  return ok(undefined);
}

/** Safely extracts a `.tar.gz` archive into an empty directory, rejecting traversal and links. */
export function safeExtractTarGz(
  archivePath: string,
  destDir: string,
): Outcome<void> {
  const list = spawnSync("tar", ["-tzf", archivePath], {
    encoding: "utf8",
    timeout: 60_000,
  });
  if (list.error !== undefined || list.status !== 0)
    return refuse(
      "authority-unverified",
      "downloaded archive is corrupted or unreadable",
    );
  const entries = (list.stdout ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  if (entries.length === 0 || entries.some((entry) => !isSafeEntry(entry)))
    return refuse(
      "authority-unverified",
      "downloaded archive contains unsafe paths",
    );
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  const extracted = spawnSync(
    "tar",
    [
      "-xzf",
      archivePath,
      "--no-same-owner",
      "--no-same-permissions",
      "-C",
      destDir,
    ],
    { encoding: "utf8", timeout: 120_000 },
  );
  if (extracted.error !== undefined || extracted.status !== 0)
    return refuse(
      "authority-unverified",
      "downloaded archive failed to extract cleanly",
    );
  return checkExtractedTree(destDir);
}
