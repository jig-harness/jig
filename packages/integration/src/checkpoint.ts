import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { integration } from "@jig/protocol/bindings/integration";
import {
  type IntakeRequest,
  type InventoryBoundary,
  type InventoryPayload,
  isIntakeRequest,
  PollStopped,
} from "./intake.ts";

export type Cursor = string | null;
export type Pending = {
  request: IntakeRequest;
  nextCursor: Cursor;
  done: boolean;
  gap: boolean;
};

export interface Scan {
  boundary: InventoryBoundary;
  pageSeq: number;
  snapshotToken?: string;
  consistencyMode?: InventoryPayload["consistencyMode"];
}

export interface Checkpoint {
  version: 1;
  target: string;
  cursor: Cursor;
  incomplete: boolean;
  gapInProgress: boolean;
  lastReadAtMs?: number;
  lastAcknowledgedAtMs?: number;
  lastCompletedAtMs?: number;
  lastGapAtMs?: number;
  scan?: Scan;
  pending?: Pending;
}

const maxCheckpointBytes = 2 * 1024 * 1024;

export function validCursor(value: unknown): value is Cursor {
  return (
    value === null ||
    (typeof value === "string" && value.length > 0 && value.length <= 8192)
  );
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function timestamp(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
  );
}

function positiveInteger(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function snapshotToken(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(value))
  );
}

function validScan(value: unknown): boolean {
  if (value === undefined) return true;
  if (
    !record(value) ||
    !positiveInteger(value.pageSeq) ||
    ![undefined, "individually-confirmed", "consistent-snapshot"].includes(
      value.consistencyMode as string | undefined,
    ) ||
    !snapshotToken(value.snapshotToken)
  )
    return false;
  return (
    integration.routes["intake.inventory.start"]?.replies
      .find((reply) => reply.kind === "intake.inventory.boundary")
      ?.check({
        kind: "intake.inventory.boundary",
        v: 1,
        id: "stored-boundary",
        replyTo: "stored-start",
        payload: value.boundary,
      }) === true
  );
}

function validPending(value: unknown): boolean {
  return (
    value === undefined ||
    (record(value) &&
      isIntakeRequest(value.request) &&
      validCursor(value.nextCursor) &&
      typeof value.done === "boolean" &&
      typeof value.gap === "boolean")
  );
}

function validCheckpoint(value: unknown, target: string): value is Checkpoint {
  return (
    record(value) &&
    value.version === 1 &&
    value.target === target &&
    validCursor(value.cursor) &&
    typeof value.incomplete === "boolean" &&
    typeof value.gapInProgress === "boolean" &&
    [
      value.lastReadAtMs,
      value.lastAcknowledgedAtMs,
      value.lastCompletedAtMs,
      value.lastGapAtMs,
    ].every(timestamp) &&
    validScan(value.scan) &&
    validPending(value.pending)
  );
}

export function loadCheckpoint(path: string, target: string): Checkpoint {
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return {
        version: 1,
        target,
        cursor: null,
        incomplete: false,
        gapInProgress: false,
      };
    throw new PollStopped("checkpoint-unavailable");
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxCheckpointBytes)
      throw new PollStopped("invalid-checkpoint");
    const value: unknown = JSON.parse(readFileSync(fd, "utf8"));
    if (!validCheckpoint(value, target))
      throw new PollStopped("invalid-checkpoint");
    return value;
  } catch {
    throw new PollStopped("invalid-checkpoint");
  } finally {
    closeSync(fd);
  }
}

/** Write and flush the replacement before changing the directory entry. */
export function saveCheckpoint(path: string, state: Checkpoint): void {
  const parent = dirname(path);
  const temporary = join(
    parent,
    `.${basename(path)}.${crypto.randomUUID()}.tmp`,
  );
  let temporaryExists = false;
  try {
    const fd = openSync(temporary, "wx", 0o600);
    temporaryExists = true;
    try {
      writeFileSync(fd, JSON.stringify(state));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
    temporaryExists = false;
    if (process.platform !== "win32") {
      const dir = openSync(parent, "r");
      try {
        fsyncSync(dir);
      } finally {
        closeSync(dir);
      }
    }
  } catch {
    throw new PollStopped("checkpoint-unavailable");
  } finally {
    if (temporaryExists) {
      try {
        rmSync(temporary, { force: true });
      } catch {
        // The atomic replacement failed. This private temporary file may remain.
      }
    }
  }
}
