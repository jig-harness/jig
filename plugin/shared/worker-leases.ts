/**
 * Read-only inspection of legacy isolated-brief slot leases, shared by the
 * earlier runner and the dispatcher.
 *
 * A worker records its slot as a lease file under
 * `<stateDir>/leases/<lease-id>.json`, judged here with `liveness.ts`
 * (`isAliveSync`) so a crashed worker's lease never holds its slot while
 * foreign or unverifiable leases stay counted (fail closed). Nothing here
 * reaps a lease or writes anything: the earlier runner did that under its leases
 * lock (`worker/leases.ts`), and the dispatcher only counts what is active.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isMapping } from "./config-layers.ts";
import { errnoCode, swallow } from "./errors.ts";
import {
  type HostIdentity,
  isAliveSync,
  type ProcessIdentity,
  thisHost,
} from "./liveness.ts";

/** One worker's slot lease, as its file records it. */
export interface WorkerLease {
  version: 1;
  id: string;
  run_id: string;
  brief_id: string;
  role: string;
  account: string;
  acquired_at: string;
  holder: ProcessIdentity;
}

/** How one lease file reads: one lease whose holder is alive, dead or unreadable, or no file at all. */
export type WorkerLeaseInspection =
  | { kind: "active"; lease: WorkerLease }
  | { kind: "dead"; lease: WorkerLease }
  | { kind: "empty" }
  | { kind: "unreadable"; reason: string };

/** Root directory for transient isolated-brief state outside any repository checkout. */
export function defaultWorkerStateRoot(): string {
  return join(homedir(), ".local", "state", "jig", "workers");
}

/** The leases directory under a worker state directory. */
export function workerLeasesDirectory(stateDir: string): string {
  return join(stateDir, "leases");
}

const LEASE_STRING_FIELDS = [
  "id",
  "run_id",
  "brief_id",
  "role",
  "account",
  "acquired_at",
] as const;

function isProcessIdentity(value: unknown): value is ProcessIdentity {
  if (!isMapping(value)) return false;
  return (
    typeof value.hostId === "string" &&
    typeof value.host === "string" &&
    typeof value.bootId === "string" &&
    typeof value.pid === "number" &&
    Number.isInteger(value.pid) &&
    value.pid > 0 &&
    typeof value.start === "string"
  );
}

/** A lease file's text as a lease; `null` when it is malformed or of another version. */
function parseWorkerLease(raw: string): WorkerLease | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isMapping(parsed) || parsed.version !== 1) return null;
    if (
      !LEASE_STRING_FIELDS.every((field) => typeof parsed[field] === "string")
    )
      return null;
    if (!isProcessIdentity(parsed.holder)) return null;
    return parsed as unknown as WorkerLease;
  } catch (error) {
    swallow(error, "a worker lease file did not parse as JSON");
    return null;
  }
}

/**
 * Inspect one worker lease file: `empty` when it is absent, `unreadable`
 * when it cannot be read or parsed, and otherwise the lease with its holder
 * judged alive or dead. A dead lease is reported, never reaped here.
 */
export function inspectWorkerLeaseFile(
  file: string,
  here: HostIdentity = thisHost(),
): WorkerLeaseInspection {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return { kind: "empty" };
    const msg = error instanceof Error ? error.message : String(error);
    swallow(error, `worker lease file ${file} could not be read`);
    return {
      kind: "unreadable",
      reason: `worker lease file could not be read: ${msg}`,
    };
  }
  const lease = parseWorkerLease(raw);
  if (lease === null) {
    const reason = `worker lease file ${file} is malformed or has an unsupported version`;
    swallow(new Error(reason), reason);
    return { kind: "unreadable", reason };
  }
  const verdict = isAliveSync(lease.holder, here);
  if (verdict.ok && verdict.value.state === "dead")
    return { kind: "dead", lease };
  return { kind: "active", lease };
}
