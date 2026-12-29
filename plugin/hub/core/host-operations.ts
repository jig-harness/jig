import type {
  HostScope,
  JoinRequest,
  RefusedGeneration,
  ReportRequest,
} from "./host-wire.ts";
import { operation } from "./storage.ts";

export interface IdentityKeys {
  readonly publicKey: string;
  readonly privateKey: string;
}

export interface JoinRow {
  readonly request: JoinRequest;
  readonly code: string;
  readonly address: string;
  readonly expiresAt: number;
  readonly failures: number;
  readonly grant: string | null;
  readonly refused: boolean;
}

export interface Enrollment {
  readonly host: string;
  readonly request: JoinRequest;
  readonly scope: HostScope;
  readonly enrolledAt: number;
  readonly expiresAt: number;
  readonly revokedAt: number | null;
}

export interface Authorized extends Enrollment {
  readonly kind: "host" | "watch" | "pending";
  readonly nextExpiresAt: number | null;
}

export const ensureIdentity = operation<IdentityKeys, IdentityKeys>(
  "ensureIdentity",
  "change",
);
export const getIdentity = operation<null, IdentityKeys | null>(
  "getIdentity",
  "read",
);
export const admitJoin = operation<
  { address: string; id: string; now: number },
  boolean
>("admitJoin", "change");
export const openJoin = operation<
  {
    code: string;
    pollHash: string;
    address: string;
    request: JoinRequest;
    expiresAt: number;
  },
  boolean
>("openJoin", "change");
export const findJoin = operation<
  { code: string; now: number } | { pollHash: string; now: number },
  JoinRow | null
>("findJoin", "read");
export const approveJoin = operation<
  {
    code: string;
    now: number;
    actor: string;
    grant: string | null;
    refused: boolean;
    scope: HostScope;
    fingerprint: string;
  },
  boolean
>("approveJoin", "change");
export const redeemJoin = operation<
  {
    code: string;
    now: number;
    grant: string;
    host: string;
    request: JoinRequest;
    scope: HostScope;
    credentialHash: string;
    watchHash: string;
    expiresAt: number;
  },
  boolean
>("redeemJoin", "change");
type CredentialUse = { hash: string; now: number };
export const authenticateHost = operation<CredentialUse, Authorized | null>(
  "authenticateHost",
  "read",
);
export const promoteHostCredential = operation<
  CredentialUse,
  Authorized | null
>("promoteHostCredential", "change");
export const offerRotation = operation<
  {
    host: string;
    currentHash: string;
    nextHash: string;
    expiresAt: number;
    now: number;
  },
  number | null
>("offerRotation", "change");
export const revokeHost = operation<
  { host: string; now: number; actor: string },
  boolean
>("revokeHost", "change");
export const listHosts = operation<null, Enrollment[]>("listHosts", "read");
export const readCheckpoint = operation<{ incarnation: string }, number | null>(
  "readCheckpoint",
  "read",
);
/** A repository's newest complete line for the given host incarnation. */
export const readLineReport = operation<
  { incarnation: string; repository: string },
  Record<string, unknown> | null
>("readLineReport", "read");
export const writeReport = operation<
  ReportRequest & { now: number },
  | { stale: true }
  | {
      stale: false;
      acknowledgement: number;
      /** Line generations over the staging quota or left incomplete, acknowledged, discarded and not published. */
      refused?: readonly RefusedGeneration[];
      /** Split lines over the part limit, acknowledged and not published. */
      skipped?: readonly {
        repository: string;
        generation: number;
        parts: number;
      }[];
    }
>("writeReport", "change");
