// Scope: atomic private file replacement (mode 0600, optional fchown to the
// Hub service account before rename) and durable non-secret state/alarm files
// for the host-side GitHub App installation token renewer.
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fchownSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  type Stats,
  writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { Refusal } from "./failure.ts";
import type { TokenOwner } from "./token-renewal-config.ts";
import type {
  TokenRenewalAlarm,
  TokenRenewalFailureCode,
} from "./token-renewal.ts";

export interface FileOps {
  readonly openSync: (path: string, flags: number, mode?: number) => number;
  readonly fchmodSync: (fd: number, mode: number) => void;
  readonly fchownSync: (fd: number, uid: number, gid: number) => void;
  readonly writeSync: (
    fd: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
  ) => number;
  readonly fsyncSync: (fd: number) => void;
  readonly closeSync: (fd: number) => void;
  readonly renameSync: (oldPath: string, newPath: string) => void;
  readonly rmSync: (
    path: string,
    options?: { readonly force?: boolean },
  ) => void;
  readonly lstatSync: (path: string) => Stats;
}

export function defaultFileOps(): FileOps {
  return {
    openSync,
    fchmodSync,
    fchownSync,
    writeSync,
    fsyncSync,
    closeSync,
    renameSync,
    rmSync,
    lstatSync,
  };
}

const PRIVATE_MODE = 0o600;
const CREATE_FLAGS =
  constants.O_WRONLY |
  constants.O_CREAT |
  constants.O_EXCL |
  (constants.O_NOFOLLOW ?? 0);

function writeAll(ops: FileOps, fd: number, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const written = ops.writeSync(fd, bytes, offset, bytes.byteLength - offset);
    if (written <= 0) throw new Refusal("token-write-failed");
    offset += written;
  }
}

const UNSUPPORTED_DIR_FSYNC = new Set([
  "EINVAL",
  "EROFS",
  "EBADF",
  "EPERM",
  "EOPNOTSUPP",
  "EISDIR",
  "ENOSYS",
]);

function syncDirectory(ops: FileOps, directory: string): void {
  let fd: number | undefined;
  try {
    fd = ops.openSync(directory, constants.O_RDONLY);
    ops.fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== undefined && UNSUPPORTED_DIR_FSYNC.has(code)) return;
    throw error;
  } finally {
    if (fd !== undefined) {
      try {
        ops.closeSync(fd);
      } catch {
        // Best-effort close on an already-synced directory descriptor.
      }
    }
  }
}

function assertNotDirectory(ops: FileOps, targetPath: string): void {
  try {
    if (ops.lstatSync(targetPath).isDirectory())
      throw new Refusal("token-write-failed");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return;
    throw error;
  }
}

/** Write `content` to a new private file in the target's directory, apply mode
 * 0600 and the optional owner on the open descriptor, flush to disk and swap
 * it into place with rename(2) so readers never observe a partial file. */
export function writeAtomicPrivateFile(
  targetPath: string,
  content: string,
  options: { readonly owner?: TokenOwner; readonly ops?: FileOps } = {},
): void {
  const ops = options.ops ?? defaultFileOps();
  const directory = dirname(targetPath);
  const tempPath = join(
    directory,
    `.${basename(targetPath)}.tmp-${randomBytes(12).toString("hex")}`,
  );
  let fd: number | undefined;
  let renamed = false;
  try {
    assertNotDirectory(ops, targetPath);
    fd = ops.openSync(tempPath, CREATE_FLAGS, PRIVATE_MODE);
    ops.fchmodSync(fd, PRIVATE_MODE);
    writeAll(ops, fd, Buffer.from(content, "utf8"));
    ops.fsyncSync(fd);
    if (options.owner !== undefined)
      ops.fchownSync(fd, options.owner.uid, options.owner.gid);
    ops.closeSync(fd);
    fd = undefined;
    ops.renameSync(tempPath, targetPath);
    renamed = true;
    syncDirectory(ops, directory);
  } catch (cause) {
    if (fd !== undefined) {
      try {
        ops.closeSync(fd);
      } catch {
        // Best-effort close before cleanup.
      }
    }
    if (!renamed) {
      try {
        ops.rmSync(tempPath, { force: true });
      } catch {
        // Best-effort cleanup of temp file.
      }
    }
    if (cause instanceof Refusal) throw cause;
    throw new Refusal("token-write-failed", cause);
  }
}

export interface TokenRenewalState {
  readonly version: 1;
  readonly expiresAt: string | null;
  readonly expiresAtMs: number | null;
  readonly renewedAt: string | null;
  readonly consecutiveFailures: number;
  readonly alarmActive: boolean;
  readonly lastFailureAt?: string;
  readonly lastFailureCode?: TokenRenewalFailureCode;
}

function nullableString(value: unknown): string | null | undefined {
  return typeof value === "string" || value === null ? value : undefined;
}

function nullableFinite(value: unknown): number | null | undefined {
  if (value === null) return null;
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function optionalFailureFields(record: Record<string, unknown>) {
  return {
    ...(typeof record.lastFailureAt === "string"
      ? { lastFailureAt: record.lastFailureAt }
      : {}),
    ...(typeof record.lastFailureCode === "string"
      ? { lastFailureCode: record.lastFailureCode as TokenRenewalFailureCode }
      : {}),
  };
}

function parseRenewalState(parsed: unknown): TokenRenewalState | undefined {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    return undefined;
  const record = parsed as Record<string, unknown>;
  if (record.version !== 1 || typeof record.alarmActive !== "boolean")
    return undefined;
  const expiresAt = nullableString(record.expiresAt);
  const expiresAtMs = nullableFinite(record.expiresAtMs);
  const renewedAt = nullableString(record.renewedAt);
  const consecutiveFailures = nonNegativeInt(record.consecutiveFailures);
  if (
    expiresAt === undefined ||
    expiresAtMs === undefined ||
    (expiresAt === null) !== (expiresAtMs === null) ||
    renewedAt === undefined ||
    consecutiveFailures === undefined
  )
    return undefined;
  return {
    version: 1,
    expiresAt,
    expiresAtMs,
    renewedAt,
    consecutiveFailures,
    alarmActive: record.alarmActive,
    ...optionalFailureFields(record),
  };
}

export type StateReadResult =
  | { readonly kind: "ok"; readonly state: TokenRenewalState }
  | { readonly kind: "missing" }
  | { readonly kind: "corrupt"; readonly cause?: unknown };

/** Read the renewer's last recorded non-secret token metadata, distinguishing
 * first-run absence (`missing`) from an unreadable or corrupt state file. */
export function loadRenewalState(file: string): StateReadResult {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    return code === "ENOENT" ? { kind: "missing" } : { kind: "corrupt", cause };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    return { kind: "corrupt", cause };
  }
  const state = parseRenewalState(parsed);
  return state === undefined ? { kind: "corrupt" } : { kind: "ok", state };
}

/** Read the renewer's last recorded non-secret token metadata, if valid. */
export function readRenewalState(file: string): TokenRenewalState | undefined {
  const loaded = loadRenewalState(file);
  return loaded.kind === "ok" ? loaded.state : undefined;
}

export function writeRenewalState(
  file: string,
  state: TokenRenewalState,
  ops?: FileOps,
): void {
  writeAtomicPrivateFile(
    file,
    `${JSON.stringify(state)}\n`,
    ops === undefined ? {} : { ops },
  );
}

export function writeAlarmFile(
  file: string,
  alarm: TokenRenewalAlarm,
  ops?: FileOps,
): void {
  writeAtomicPrivateFile(
    file,
    `${JSON.stringify(alarm)}\n`,
    ops === undefined ? {} : { ops },
  );
}

export function clearAlarmFile(file: string, ops?: FileOps): void {
  const remove = ops?.rmSync ?? rmSync;
  remove(file, { force: true });
}
