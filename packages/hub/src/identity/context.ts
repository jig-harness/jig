import type { GitHubParking } from "../../../../plugin/shared/tracker/github/parking.ts";
// Scope: what every identity operation of one Hub instance works with.
import {
  createHash,
  createHmac,
  createPublicKey,
  hkdfSync,
  type KeyObject,
} from "node:crypto";
import {
  type JoinGrant,
  keyFingerprint,
  signJoinGrant,
  wirePublicKey,
} from "@jig/protocol/host-proof";
import type { PersonReachesTopic } from "../adapters/viewer/recovered-directory.ts";
import type { GroupGrant } from "../core/viewer/group-access.ts";
import type { ForgeReader } from "../effects/forge-reading.ts";
import type { FollowupThreadsRead } from "../program/adoptions.ts";
import type { OidcSignIn } from "./sign-in.ts";
import type { DefectPhase } from "../program/defect-log.ts";
import { digestBytes } from "../recovery-log/integrity.ts";
import type {
  JoinApproval,
  StoredJoin,
} from "../storage/enrollment-records.ts";
import type { RecoveredHubStorage } from "../storage/recovered.ts";
import type { ClaimRules } from "../storage/claim-item.ts";
import type { OfferedWork } from "../storage/offers.ts";
import type { ReviewDigest } from "../storage/connection.ts";
import { canonicalJson } from "../storage/records.ts";

/** The company's identity provider, as far as it decides who may do what. */
export interface OidcAccess {
  readonly issuer: string;
  /** The ID token's claim that lists the person's groups. */
  readonly groupClaim: string;
  readonly groupGrants: readonly GroupGrant[];
  /** The repositories this Hub serves now, for a group that is given `all`. */
  readonly served: () => readonly string[];
  /** How people sign in. Without it the two sign-in routes answer nothing. */
  readonly signIn?: OidcSignIn | undefined;
}

export interface HubIdentityOptions {
  readonly hub: RecoveredHubStorage;
  readonly instance: {
    readonly instanceId: string;
    readonly generation: number;
    readonly manifestDigest: string;
  };
  readonly signingKey: KeyObject;
  /** Where the Hub's own files beside its database begin. */
  readonly databasePath: string;
  /** Hears which part of the Hub failed, for the operator's log. */
  readonly onDefect: (phase: DefectPhase) => void;
  readonly dashboardOrigin: string;
  readonly now: () => number;
  /** Where the Hub reads what became of a push or a pull request. */
  readonly forge?: ForgeReader;
  readonly followupThreads?: FollowupThreadsRead | undefined;
  readonly githubParking?: (
    repositoryId: string,
    scope: readonly string[],
  ) => Promise<GitHubParking | undefined>;
  readonly githubCloseLabels?: (
    repositoryId: string,
    scope: readonly string[],
  ) => Promise<readonly string[] | undefined>;
  /** Without it nobody signs in with the company's provider. */
  readonly oidc?: OidcAccess | undefined;
  /** What the trusted front sends with each request it verified. */
  readonly frontSecret?: string;
  /** The configured GitHub label that requests evaluation of an open issue. */
  readonly githubPickupLabel?: string | undefined;
  readonly providerRefusal?:
    | ((offer: OfferedWork, signal: AbortSignal) => Promise<string | undefined>)
    | undefined;
  /** What a claim asks about a repository, as far as that is known. */
  readonly claimRules?: ClaimRules | undefined;
  readonly dashboardApprovalHosts?: readonly string[];
  readonly agentQuestions?: boolean;
  /** Left out, it is asked of the topics that the Hub stores. */
  readonly personReachesTopic?: PersonReachesTopic | undefined;
  /** Cryptographically random bytes for names, codes and secrets. */
  readonly random: (size: number) => Buffer;
  /** Cleanup hooks that finish before the Hub acknowledges a revocation, a
   * grant without any repository left, or a sign-out. */
  readonly onViewerRevoked?: (principalId: string) => void;
  readonly onViewerGrantNarrowed?: (
    principalId: string,
    repositories: readonly string[],
  ) => Promise<void> | void;
  readonly onSessionsEnded?: (
    principalId: string,
    sessionHash: string,
    all: boolean,
  ) => void;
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

/** A secret of this instance for one purpose. A second instance derives
 * another one, even from the same signing key. */
export function derivedKey(
  { instance, signingKey }: Pick<HubIdentityOptions, "instance" | "signingKey">,
  purpose:
    | "viewer-csrf"
    | "viewer-cursor"
    | "viewer-feed"
    | "host-cursor"
    | "review-comment"
    | "topics"
    | "topic-list"
    | "topic-token",
) {
  const secret = signingKey.export({ type: "pkcs8", format: "der" });
  return new Uint8Array(
    hkdfSync("sha256", secret, instance.instanceId, `jig-${purpose}`, 32),
  );
}

/** Stands for a review thread, its pull request, or the version that a comment
 * was written on, where the ID or the commit would lead to the account that wrote it. Only
 * this instance can make it. With another signing key the same thread looks new,
 * and never like another one. */
export function reviewDigestOf(
  context: Parameters<typeof derivedKey>[0],
): ReviewDigest {
  const key = derivedKey(context, "review-comment");
  return (kind, partition, value) =>
    createHmac("sha256", key)
      .update(canonicalJson([kind, partition, value]))
      .digest("hex");
}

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
