/** Host credentials live beside dispatcher state, separate from the machine file. */
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { stateRoot } from "../../dispatch/receipts.ts";
import { isMapping } from "../../shared/config-layers.ts";
import { errnoCode } from "../../shared/errors.ts";
import { tryFileLockSync, withFileLock } from "../../shared/file-lock.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { hubOrigin, isHubFingerprint } from "./client.ts";

export interface HubCredentials {
  host: string;
  credential: string;
  watchCredential: string;
  expiresAt: number;
  url: string;
  fingerprint: string;
}

function credentialsFile(): string {
  return join(stateRoot(), "hub", "credentials.json");
}

function safeOwner(uid: number): boolean {
  return process.getuid === undefined || uid === process.getuid();
}

function validCredential(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
}

export function withEnrollmentLock<T>(
  work: () => Outcome<T, "unreadable" | "invalid">,
  path = credentialsFile(),
): Outcome<T, "unreadable" | "invalid"> {
  try {
    const locked = tryFileLockSync(path, work, {
      root: dirname(path),
      name: "hub-enrollment",
    });
    return locked === null
      ? failed(
          "unreadable",
          "another process is updating the host's hub enrollment",
        )
      : locked.value;
  } catch {
    return failed("unreadable", "cannot lock the host's hub enrollment");
  }
}

/** A join holds the same lock until its grant is redeemed and saved. */
export async function withJoinLock(
  work: () => Promise<number>,
): Promise<Outcome<number, "unreadable">> {
  const path = credentialsFile();
  try {
    const locked = await withFileLock(path, work, {
      root: dirname(path),
      name: "hub-enrollment",
      waitMs: 0,
    });
    return locked === null
      ? failed(
          "unreadable",
          "another process is updating the host's hub enrollment",
        )
      : ok(locked.value);
  } catch {
    return failed("unreadable", "cannot complete the host's hub enrollment");
  }
}

export function readHubCredentials(
  path = credentialsFile(),
): Outcome<HubCredentials | null, "unreadable" | "invalid"> {
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    return errnoCode(error) === "ENOENT"
      ? ok(null)
      : failed(
          "unreadable",
          `cannot open the host's hub credentials at ${path}`,
          error,
        );
  }
  const credentials = readCredentialFile(fd, path);
  try {
    closeSync(fd);
  } catch (error) {
    if (credentials.ok)
      return failed(
        "unreadable",
        `cannot close the host's hub credentials file at ${path}`,
        error,
      );
  }
  return credentials;
}

function readCredentialFile(
  fd: number,
  path: string,
): Outcome<HubCredentials, "unreadable" | "invalid"> {
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      !safeOwner(stat.uid) ||
      (stat.mode & 0o077) !== 0 ||
      stat.size > 4096
    )
      return failed(
        "invalid",
        "the host's hub credentials must be a private regular file owned by this user",
      );
    const value: unknown = JSON.parse(readFileSync(fd, "utf8"));
    return decodeCredentials(value);
  } catch (error) {
    // JSON parser errors may include bytes from the credentials file.
    if (error instanceof SyntaxError)
      return failed(
        "invalid",
        `the hub credentials at ${path} are not valid JSON`,
      );
    return failed(
      "unreadable",
      `cannot read the host's hub credentials at ${path}`,
      error,
    );
  }
}

function decodeCredentials(value: unknown): Outcome<HubCredentials, "invalid"> {
  if (
    !isMapping(value) ||
    value.schema !== "hub-credentials/v1" ||
    typeof value.host !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(value.host) ||
    !validCredential(value.credential) ||
    !validCredential(value.watchCredential) ||
    typeof value.expiresAt !== "number" ||
    !Number.isSafeInteger(value.expiresAt) ||
    value.expiresAt <= 0 ||
    typeof value.url !== "string" ||
    !hubOrigin(value.url).ok ||
    !isHubFingerprint(value.fingerprint)
  )
    return failed("invalid", "the host's hub credentials have invalid fields");
  return ok({
    host: value.host,
    credential: value.credential,
    watchCredential: value.watchCredential,
    expiresAt: value.expiresAt,
    url: value.url,
    fingerprint: value.fingerprint,
  });
}

export function writeHubCredentials(
  credentials: HubCredentials,
  path = credentialsFile(),
): Outcome<void, "unreadable" | "invalid"> {
  const value = { schema: "hub-credentials/v1", ...credentials };
  const decoded = decodeCredentials(value);
  if (!decoded.ok) return decoded;
  try {
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (
      !stat.isDirectory() ||
      !safeOwner(stat.uid) ||
      (stat.mode & 0o077) !== 0
    )
      return failed(
        "invalid",
        "the host's hub credential directory must be private and owned by this user",
      );
    replaceFile(path, JSON.stringify(value), 0o600);
    return ok(undefined);
  } catch {
    return failed("unreadable", "cannot save the host's hub credentials");
  }
}

export function removeHubCredentials(
  path = credentialsFile(),
): Outcome<void, "unreadable"> {
  try {
    rmSync(path, { force: true });
    return ok(undefined);
  } catch {
    return failed("unreadable", "cannot remove the host's hub credentials");
  }
}

/** A delayed hello must not overwrite a newer rotation or recreate credentials after leave. */
export function rotateHubCredentials(
  expected: HubCredentials,
  credential: string,
  expiresAt: number,
  path = credentialsFile(),
): Outcome<HubCredentials, "unreadable" | "invalid"> {
  return withEnrollmentLock(() => {
    const current = readHubCredentials(path);
    if (!current.ok) return current;
    const value = current.value;
    if (
      value === null ||
      value.host !== expected.host ||
      value.url !== expected.url ||
      value.fingerprint !== expected.fingerprint ||
      value.watchCredential !== expected.watchCredential
    )
      return failed(
        "invalid",
        "the host's hub enrollment changed during hello",
      );
    if (value.credential !== expected.credential) return ok(value);
    const updated = { ...value, credential, expiresAt };
    const saved = writeHubCredentials(updated, path);
    return saved.ok ? ok(updated) : saved;
  }, path);
}

/** Publish a complete file, with its requested mode already set. */
export function replaceFile(path: string, text: string, mode: number): void {
  const staged = `${path}.${process.pid}.${randomUUID()}`;
  try {
    const fd = openSync(staged, "wx", mode);
    try {
      writeFileSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(staged, path);
  } finally {
    rmSync(staged, { force: true });
  }
}
