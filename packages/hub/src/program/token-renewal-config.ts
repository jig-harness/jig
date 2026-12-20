// Scope: configuration and private-key loading for the host-side GitHub App
// installation token renewer. Keeps the App's private key outside the Hub's
// configuration and service account, and refuses any write-scoped permission.
import { createPrivateKey, type KeyObject } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { Refusal } from "./failure.ts";
import { ConfigurationError, exact, path } from "./fields.ts";

const APP_ID = /^[A-Za-z0-9._-]{1,128}$/;
const INSTALLATION_ID = /^[1-9]\d{0,19}$/;
const REPO_NAME = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
const PERMISSION_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_TOKEN_FILES = 16;
const MAX_ALARM_ARGS = 16;
const MAX_REPOSITORIES = 100;
const MAX_PERMISSIONS = 32;
const MAX_UID_GID = 2_147_483_647;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 15_000;

export interface TokenOwner {
  readonly uid: number;
  readonly gid: number;
}

export interface TokenRenewalConfig {
  readonly appId: string;
  readonly installationId: string;
  readonly privateKeyFile: string;
  readonly tokenFiles: readonly string[];
  readonly stateFile: string;
  readonly tokenOwner?: TokenOwner;
  readonly alarmFile?: string;
  readonly alarmCommand?: readonly string[];
  readonly repositories?: readonly string[];
  readonly permissions?: Readonly<Record<string, "read">>;
  readonly requestTimeoutMs: number;
}

function fail(problem: string): never {
  throw new ConfigurationError(problem);
}

function matchString(value: unknown, pattern: RegExp, field: string): string {
  return typeof value === "string" && pattern.test(value)
    ? value
    : fail(`Invalid ${field}`);
}

function distinctStrings(
  value: unknown,
  field: string,
  max: number,
  parse: (entry: unknown) => string,
  keyOf: (entry: string) => string = (entry) => entry,
): readonly string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > max)
    return fail(`Invalid ${field}`);
  const items = value.map(parse);
  if (new Set(items.map(keyOf)).size !== items.length)
    return fail(`Repeated entry in ${field}`);
  return items;
}

function parseOwner(value: unknown): TokenOwner {
  exact(value, ["uid", "gid"]);
  const { uid, gid } = value;
  const validId = (id: unknown): id is number =>
    Number.isSafeInteger(id) &&
    (id as number) >= 0 &&
    (id as number) <= MAX_UID_GID;
  if (!validId(uid) || !validId(gid)) return fail("Invalid tokenOwner");
  return { uid, gid };
}

function parseAlarmCommand(value: unknown): readonly string[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_ALARM_ARGS
  )
    return fail("Invalid alarmCommand");
  const args = value.map((entry, index) => {
    if (typeof entry !== "string" || entry.length === 0 || entry.includes("\0"))
      return fail("Invalid alarmCommand");
    return index === 0 ? path(entry) : entry;
  });
  return args;
}

function parsePermissions(value: unknown): Readonly<Record<string, "read">> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return fail("Invalid permissions");
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0 || entries.length > MAX_PERMISSIONS)
    return fail("Invalid permissions");
  const result: Record<string, "read"> = {};
  for (const [name, level] of entries) {
    if (!PERMISSION_NAME.test(name) || level !== "read")
      return fail("Invalid permissions");
    result[name] = "read";
  }
  return result;
}

function parseTimeout(value: unknown): number {
  if (value === undefined) return DEFAULT_TIMEOUT_MS;
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < MIN_TIMEOUT_MS ||
    (value as number) > MAX_TIMEOUT_MS
  )
    return fail("Invalid requestTimeoutMs");
  return value as number;
}

function assertDistinctPaths(paths: readonly string[]): void {
  const normalized = paths.map((entry) => resolve(entry));
  if (new Set(normalized).size !== normalized.length)
    fail("Overlapping paths in token renewal configuration");
}

/** Parse and validate the host renewer's JSON configuration file. */
export function readTokenRenewalConfig(file: string): TokenRenewalConfig {
  const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return fail("Invalid token renewal configuration");
  const {
    tokenOwner,
    alarmFile,
    alarmCommand,
    repositories,
    permissions,
    requestTimeoutMs,
    ...required
  } = raw as Record<string, unknown>;
  exact(required, [
    "appId",
    "installationId",
    "privateKeyFile",
    "tokenFiles",
    "stateFile",
  ]);
  const privateKeyFile = path(required.privateKeyFile);
  const stateFile = path(required.stateFile);
  const tokenFiles = distinctStrings(
    required.tokenFiles,
    "tokenFiles",
    MAX_TOKEN_FILES,
    path,
    (entry) => resolve(entry),
  );
  const parsedAlarmFile = alarmFile === undefined ? undefined : path(alarmFile);
  assertDistinctPaths([
    privateKeyFile,
    stateFile,
    ...tokenFiles,
    ...(parsedAlarmFile === undefined ? [] : [parsedAlarmFile]),
  ]);
  return {
    appId: matchString(required.appId, APP_ID, "appId"),
    installationId: matchString(
      required.installationId,
      INSTALLATION_ID,
      "installationId",
    ),
    privateKeyFile,
    tokenFiles,
    stateFile,
    ...(tokenOwner === undefined ? {} : { tokenOwner: parseOwner(tokenOwner) }),
    ...(parsedAlarmFile === undefined ? {} : { alarmFile: parsedAlarmFile }),
    ...(alarmCommand === undefined
      ? {}
      : { alarmCommand: parseAlarmCommand(alarmCommand) }),
    ...(repositories === undefined
      ? {}
      : {
          repositories: distinctStrings(
            repositories,
            "repositories",
            MAX_REPOSITORIES,
            (entry) => matchString(entry, REPO_NAME, "repositories"),
          ),
        }),
    ...(permissions === undefined
      ? {}
      : { permissions: parsePermissions(permissions) }),
    requestTimeoutMs: parseTimeout(requestTimeoutMs),
  };
}

const PRIVATE_KEY_OPEN_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

/** Read the App's private key file without allowing read-only mount exemptions
 * (such as systemd's ProtectSystem=strict) to bypass owner or mode checks. */
function readPrivateKeyBytes(file: string): string {
  let fd: number;
  try {
    fd = openSync(file, PRIVATE_KEY_OPEN_FLAGS);
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ELOOP")
      throw new Refusal("insecure-secret-file", cause, file);
    throw new Refusal("private-key-unreadable", cause, file);
  }
  try {
    const stat = fstatSync(fd);
    const account = process.getuid?.() ?? stat.uid;
    if (!stat.isFile() || stat.uid !== account || (stat.mode & 0o077) !== 0)
      throw new Refusal("insecure-secret-file", undefined, file);
    return readFileSync(fd, "utf8");
  } catch (cause) {
    if (cause instanceof Refusal) throw cause;
    throw new Refusal("private-key-unreadable", cause, file);
  } finally {
    closeSync(fd);
  }
}

/** Read and verify the GitHub App's RSA private key from a private file. */
export function readAppPrivateKey(file: string): KeyObject {
  const pem = readPrivateKeyBytes(file);
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== "rsa")
      throw new Refusal("invalid-private-key");
    return key;
  } catch (error) {
    if (error instanceof Refusal) throw error;
    throw new Refusal("invalid-private-key", error);
  }
}
