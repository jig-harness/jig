// Scope: the private file an enrolled host keeps for one hub, as every program
// of that host reads it. Only the enrollment commands write it.
import { readFileSync } from "node:fs";
import { type HostScope, isHostScope } from "./contract/entry.ts";
import { EnrollmentFailure } from "./enrollment-failure.ts";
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

/** One program writes the file, so check only what a request signs. */
function isStored(value: unknown): value is Enrollment {
  if (typeof value !== "object" || value === null) return false;
  const stored = value as Record<string, unknown>;
  return (
    stored.version === 1 &&
    texts.every((name) => typeof stored[name] === "string") &&
    isHostScope(stored.scope)
  );
}

/** The enrollment with this hub, or nothing when the host has not joined it. */
export function readEnrollmentFile(
  path: string,
  instanceId?: string,
): Enrollment | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const value: unknown = JSON.parse(text);
  if (
    !isStored(value) ||
    (instanceId !== undefined && value.instanceId !== instanceId)
  )
    throw new EnrollmentFailure(
      "not-enrolled",
      "The enrollment file is not one the enrollment commands wrote",
    );
  return value;
}
