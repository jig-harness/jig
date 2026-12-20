// Scope: what a host keeps of its enrollment: one private file per hub
// instance, replaced whole. It holds the signing key, so only this account may
// read it, and nothing of it is ever printed.
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type HostScope, isHostScope } from "@jig/protocol/contract";
import { EnrollmentFailure } from "./failure.ts";
import type { HubPin } from "./hub-client.ts";

/** The keys of a rotation that was asked for and not yet answered. A repeated
 * request must carry them again to get the same answer. */
export interface PendingRotation {
  readonly idempotencyKey: string;
  readonly privateKey: string;
  readonly encryptionKey: string;
}

export interface Enrollment extends HubPin {
  readonly version: 1;
  readonly recoveryEpoch: number;
  readonly hostId: string;
  readonly role: "dispatcher" | "integration";
  readonly ownerEligible: boolean;
  readonly credentialId: string;
  readonly credentialSecret: string;
  readonly privateKey: string;
  readonly incarnation: string;
  readonly authorityGeneration: number;
  readonly grantRevision: number;
  readonly grantExpiresAtMs: number;
  readonly scope: HostScope;
  /** Written before the hub is asked, so a lost answer is asked for again. */
  readonly nextIncarnation?: string;
  readonly rotation?: PendingRotation;
  readonly leaving?: {
    readonly idempotencyKey: string;
    readonly reason: "operator-leave" | "decommission";
  };
}

const texts = [
  "hubUrl",
  "instanceId",
  "hubKeyFingerprint",
  "hostId",
  "credentialId",
  "credentialSecret",
  "privateKey",
  "incarnation",
] as const;

/** This program is the file's only writer, so check what a request signs. */
function isStored(value: unknown): value is Enrollment {
  if (typeof value !== "object" || value === null) return false;
  const stored = value as Record<string, unknown>;
  return (
    stored.version === 1 &&
    texts.every((name) => typeof stored[name] === "string") &&
    isHostScope(stored.scope)
  );
}

export const defaultStateDirectory = () =>
  join(homedir(), ".jig", "dispatcher");

export function openEnrollmentState(directory: string, instanceId: string) {
  const path = join(directory, `${instanceId}.json`);

  function read(): Enrollment | undefined {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const value: unknown = JSON.parse(text);
    if (!isStored(value) || value.instanceId !== instanceId)
      throw new EnrollmentFailure(
        "not-enrolled",
        "The enrollment file is not one this program wrote",
      );
    return value;
  }

  function write(enrollment: Enrollment): Enrollment {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    const next = `${path}.next`;
    rmSync(next, { force: true });
    const file = openSync(next, "wx", 0o600);
    try {
      writeFileSync(file, JSON.stringify(enrollment));
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    renameSync(next, path);
    syncDirectory();
    return enrollment;
  }

  function syncDirectory() {
    const folder = openSync(directory, "r");
    try {
      fsyncSync(folder);
    } finally {
      closeSync(folder);
    }
  }

  return {
    read,
    write,
    /** The enrollment of a host that has not asked to leave. */
    require(): Enrollment {
      const enrollment = read();
      if (!enrollment)
        throw new EnrollmentFailure(
          "not-enrolled",
          "This host has not joined that hub",
        );
      if (enrollment.leaving)
        throw new EnrollmentFailure(
          "leaving",
          "This host asked to leave. Run leave again to finish",
        );
      return enrollment;
    },
    remove() {
      rmSync(path, { force: true });
      syncDirectory();
    },
  };
}

export type EnrollmentState = ReturnType<typeof openEnrollmentState>;
