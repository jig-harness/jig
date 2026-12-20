// Scope: what every identity operation of one Hub instance works with.
import { createHash, createPublicKey, type KeyObject } from "node:crypto";
import {
  type JoinGrant,
  keyFingerprint,
  signJoinGrant,
  wirePublicKey,
} from "@jig/protocol/host-proof";
import type { ForgeReader } from "../effects/forge-reading.ts";
import { digestBytes } from "../recovery-log/integrity.ts";
import type {
  JoinApproval,
  StoredJoin,
} from "../storage/enrollment-records.ts";
import type { RecoveredHubStorage } from "../storage/recovered.ts";
import { canonicalJson } from "../storage/records.ts";

export interface HubIdentityOptions {
  readonly hub: RecoveredHubStorage;
  readonly instance: {
    readonly instanceId: string;
    readonly generation: number;
    readonly manifestDigest: string;
  };
  readonly signingKey: KeyObject;
  readonly dashboardOrigin: string;
  readonly now: () => number;
  /** Where the Hub reads what became of a push or a pull request. */
  readonly forge?: ForgeReader;
  /** What the trusted front sends with each request it verified. */
  readonly frontSecret?: string;
  /** Cryptographically random bytes for names, codes and secrets. */
  readonly random: (size: number) => Buffer;
}

export interface IdentityContext extends HubIdentityOptions {
  readonly hubKey: KeyObject;
  readonly hubKeyFingerprint: string;
}

export function identityContext(options: HubIdentityOptions): IdentityContext {
  const hubKey = createPublicKey(options.signingKey);
  return {
    ...options,
    hubKey,
    hubKeyFingerprint: keyFingerprint(wirePublicKey(hubKey)),
  };
}

export const secretHash = (secret: string) =>
  createHash("sha256").update(secret).digest("hex");

/** The signed grant of an approved join. The join's stored terms decide every
 * byte, so each poll returns the same token and nothing secret is kept. */
export function joinGrantToken(
  { instance, signingKey }: IdentityContext,
  join: StoredJoin,
  approval: JoinApproval,
): string {
  const grant: JoinGrant = {
    instanceId: instance.instanceId,
    recoveryEpoch: join.recoveryEpoch,
    joinId: join.joinId,
    hostId: approval.hostId,
    enrollmentGeneration: approval.generation,
    role: join.role,
    hostKind: join.hostKind,
    ownerEligible: approval.ownerEligible,
    totalSlots: join.totalSlots,
    scopeDigest: digestBytes(
      new TextEncoder().encode(canonicalJson(approval.scope)),
    ),
    publicKey: join.publicKey,
    encryptionPublicKey: join.encryptionPublicKey,
    redeemChallenge: approval.redeemChallenge,
    expiresAtMs: join.expiresAtMs,
  };
  return signJoinGrant(grant, signingKey);
}
