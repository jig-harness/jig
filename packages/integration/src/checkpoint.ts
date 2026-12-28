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
  type BatchRefusalCode,
  batchRefusalCodes,
  type IntakeRequest,
  type InventoryBoundary,
  type InventoryPayload,
  isIntakeRequest,
  type PollDiagnosticHandler,
  PollStopped,
  reportDiagnostic,
} from "./intake.ts";
import type { GapLog } from "./gaps.ts";

export type Cursor = string | null;
export type Pending = {
  request: IntakeRequest;
  nextCursor: Cursor;
  done: boolean;
  gap: boolean;
  /** The last time the Hub returned `invalid-request` for this saved page. */
  invalidRequestAtMs?: number;
  /** The recorded gap this page was read for. */
  repairOf?: string;
};

export interface Scan {
  boundary: InventoryBoundary;
  pageSeq: number;
  snapshotToken?: string;
  consistencyMode?: InventoryPayload["consistencyMode"];
}

/** The last dropped batch and the cursor its page was read from. */
export interface Refusal {
  code: BatchRefusalCode;
  atMs: number;
  cursor: Cursor;
}

export interface Checkpoint extends GapLog {
  version: 1;
  target: string;
  cursor: Cursor;
  /** The sync from this cursor has not reached the source's end. */
  incomplete: boolean;
  lastReadAtMs?: number;
  lastAcknowledgedAtMs?: number;
  lastCompletedAtMs?: number;
  lastGapAtMs?: number;
  lastRefusal?: Refusal;
  /** Older pollers set this when they dropped a page for `invalid-request`. */
  unconfirmedDrop?: boolean;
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

function validRefusal(value: unknown): boolean {
  return (
    value === undefined ||
    (record(value) &&
      (batchRefusalCodes as readonly unknown[]).includes(value.code) &&
      typeof value.atMs === "number" &&
      timestamp(value.atMs) &&
      validCursor(value.cursor))
  );
}

function validPending(value: unknown): boolean {
  return (
    value === undefined ||
    (record(value) &&
      isIntakeRequest(value.request) &&
      validCursor(value.nextCursor) &&
      typeof value.done === "boolean" &&
      typeof value.gap === "boolean" &&
      timestamp(value.invalidRequestAtMs) &&
      (value.repairOf === undefined || typeof value.repairOf === "string"))
  );
}

function validRange(value: unknown): value is Record<string, unknown> {
  return (
    record(value) &&
    (value.reason === "missing-page" || value.reason === "incomplete-scan") &&
    validCursor(value.from) &&
    validCursor(value.to) &&
    (value.from === null || value.from !== value.to) &&
    value.recordedAtMs !== undefined &&
    timestamp(value.recordedAtMs)
  );
}

function validGap(value: unknown): boolean {
  return (
    validRange(value) &&
    typeof value.id === "string" &&
    timestamp(value.triedAtMs)
  );
}

function validRepair(value: unknown): boolean {
  return (
    validRange(value) &&
    typeof value.gapId === "string" &&
    typeof value.repairedBy === "string" &&
    (value.method === "range-read" || value.method === "complete-scan") &&
    value.repairedAtMs !== undefined &&
    timestamp(value.repairedAtMs)
  );
}

function validGapLog({ gaps, repairs }: Record<string, unknown>): boolean {
  return (
    Array.isArray(gaps) &&
    gaps.every(validGap) &&
    Array.isArray(repairs) &&
    repairs.every(validRepair)
  );
}

/** A checkpoint once kept only that a gap was open. Nobody knows where it was,
 * so everything up to the cursor has to be read again. */
function withGapLog(value: unknown): unknown {
  if (!record(value) || typeof value.gapInProgress !== "boolean") return value;
  const { gapInProgress, ...kept } = value;
  const { cursor, target, lastGapAtMs = 0 } = kept;
  const scans = typeof target === "string" && target.endsWith('"inventory"]');
  const gap = {
    id: crypto.randomUUID(),
    reason: scans ? "incomplete-scan" : "missing-page",
    from: null,
    to: scans ? null : cursor,
    recordedAtMs: lastGapAtMs,
  };
  return { gaps: gapInProgress ? [gap] : [], repairs: [], ...kept };
}

function validCheckpoint(value: unknown, target: string): value is Checkpoint {
  return (
    record(value) &&
    value.version === 1 &&
    value.target === target &&
    validCursor(value.cursor) &&
    typeof value.incomplete === "boolean" &&
    validGapLog(value) &&
    [
      value.lastReadAtMs,
      value.lastAcknowledgedAtMs,
      value.lastCompletedAtMs,
      value.lastGapAtMs,
    ].every(timestamp) &&
    validRefusal(value.lastRefusal) &&
    [undefined, true].includes(value.unconfirmedDrop as true | undefined) &&
    validScan(value.scan) &&
    validPending(value.pending)
  );
}

function closeFile(fd: number): PollStopped | undefined {
  try {
    closeSync(fd);
    return undefined;
  } catch (cause) {
    return new PollStopped("checkpoint-unavailable", {
      operation: "checkpoint-close",
      cause,
    });
  }
}

function useFile<T>(
  fd: number,
  diagnostic: PollDiagnosticHandler | undefined,
  use: (fd: number) => T,
): T {
  let result: T;
  try {
    result = use(fd);
  } catch (cause) {
    const failure = closeFile(fd);
    if (failure) reportDiagnostic(diagnostic, failure);
    throw cause;
  }
  const failure = closeFile(fd);
  if (failure) throw failure;
  return result;
}

function openCheckpoint(path: string): number | undefined {
  try {
    return openSync(
      path,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
  } catch (cause) {
    if (cause instanceof Error && "code" in cause && cause.code === "ENOENT")
      return undefined;
    throw new PollStopped("checkpoint-unavailable", {
      operation: "checkpoint-open",
      cause,
    });
  }
}

function readCheckpoint(
  fd: number,
  diagnostic: PollDiagnosticHandler | undefined,
): string {
  try {
    return useFile(fd, diagnostic, (file) => {
      const stat = fstatSync(file);
      if (!stat.isFile() || stat.size > maxCheckpointBytes)
        throw new PollStopped("invalid-checkpoint", {
          operation: "checkpoint-validate",
          cause: "The checkpoint must be a regular file of at most 2 MiB",
        });
      return readFileSync(file, "utf8");
    });
  } catch (cause) {
    if (cause instanceof PollStopped) throw cause;
    throw new PollStopped("checkpoint-unavailable", {
      operation: "checkpoint-read",
      cause,
    });
  }
}

function parseCheckpoint(text: string, target: string): Checkpoint {
  let value: unknown;
  try {
    value = withGapLog(JSON.parse(text));
  } catch (cause) {
    throw new PollStopped("invalid-checkpoint", {
      operation: "checkpoint-parse",
      cause,
    });
  }
  if (!validCheckpoint(value, target))
    throw new PollStopped("invalid-checkpoint", {
      operation: "checkpoint-validate",
      cause: "The checkpoint does not match the target or its required fields",
    });
  return value;
}

export function loadCheckpoint(
  path: string,
  target: string,
  diagnostic: PollDiagnosticHandler | undefined,
): Checkpoint {
  const fd = openCheckpoint(path);
  if (fd === undefined)
    return {
      version: 1,
      target,
      cursor: null,
      incomplete: false,
      gaps: [],
      repairs: [],
    };
  return parseCheckpoint(readCheckpoint(fd, diagnostic), target);
}

/** Write and flush the replacement before changing the directory entry. */
export function saveCheckpoint(
  path: string,
  state: Checkpoint,
  diagnostic: PollDiagnosticHandler | undefined,
): void {
  const parent = dirname(path);
  const temporary = join(
    parent,
    `.${basename(path)}.${crypto.randomUUID()}.tmp`,
  );
  let temporaryExists = false;
  try {
    const fd = openSync(temporary, "wx", 0o600);
    temporaryExists = true;
    useFile(fd, diagnostic, (file) => {
      writeFileSync(file, JSON.stringify(state));
      fsyncSync(file);
    });
    renameSync(temporary, path);
    temporaryExists = false;
    if (process.platform !== "win32") {
      const dir = openSync(parent, "r");
      useFile(dir, diagnostic, fsyncSync);
    }
  } catch (cause) {
    if (cause instanceof PollStopped) throw cause;
    throw new PollStopped("checkpoint-unavailable", {
      operation: "checkpoint-write",
      cause,
    });
  } finally {
    if (temporaryExists) {
      try {
        rmSync(temporary, { force: true });
      } catch (cause) {
        reportDiagnostic(
          diagnostic,
          new PollStopped("checkpoint-unavailable", {
            operation: "checkpoint-cleanup",
            cause,
          }),
        );
      }
    }
  }
}
