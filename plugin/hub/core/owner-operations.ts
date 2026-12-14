import { operation } from "./storage.ts";

/** A disable, or the tombstone that superseded it. Generations are per repository. */
export interface OwnerDisable {
  readonly repository: string;
  readonly generation: number;
  /** The end of the release drain, or null for an undo tombstone. */
  readonly disabledUntil: number | null;
  /** The only enrollment that can run offline under this release. */
  readonly designatedHost?: string;
  /** Latest signed expiry any retry of this designation may issue. */
  readonly proofExpiresAt?: number;
  /** The external record fences retries once undo starts, even after a restore. */
  readonly undoStarted?: true;
}

export interface OwnerLease {
  readonly host: string;
  readonly leaseUntil: number;
}

export interface OwnerDecision {
  readonly disable: OwnerDisable | null;
  readonly lease: OwnerLease | null;
  readonly outcome: "granted" | "renewed" | "held" | "none" | "disabled";
}

export const decideOwner = operation<
  { host: string; now: number; claim: boolean; renew: boolean },
  OwnerDecision
>("decideOwner", "change");

export const readOwnerLease = operation<null, OwnerLease | null>(
  "readOwnerLease",
  "read",
);

export const readOwnerDisable = operation<null, OwnerDisable | null>(
  "readOwnerDisable",
  "read",
);

/** An accepted disable also revokes the lease in the same partition. */
export const recordOwnerDisable = operation<OwnerDisable, boolean>(
  "recordOwnerDisable",
  "change",
);

export interface OwnerUndo {
  readonly repository: string;
  readonly token: string;
  readonly generation: number;
  readonly requestedAt: number;
  readonly designatedHost?: string;
  readonly proofExpiresAt?: number;
  readonly state: "pending" | "cancelled" | "sealed";
}

export const startOwnerUndo = operation<Omit<OwnerUndo, "state">, null>(
  "startOwnerUndo",
  "change",
);

export const readOwnerUndo = operation<
  { repository: string },
  OwnerUndo | null
>("readOwnerUndo", "read");

export const pendingOwnerUndos = operation<null, OwnerUndo[]>(
  "pendingOwnerUndos",
  "read",
);

export const observeOwnerUndo = operation<
  {
    repository: string;
    token: string;
    host: string;
    now: number;
    state: "clean" | "claimed" | "unclean";
  },
  boolean
>("observeOwnerUndo", "change");

export type UndoSeal = "waiting" | "sealed" | "cancelled" | "superseded";

/** Seals the request atomically with the enrollment and acknowledgement reads. */
export const sealOwnerUndo = operation<
  { repository: string; token: string; now: number },
  UndoSeal
>("sealOwnerUndo", "change");

export const keepOwnerEpoch = operation<{ host: string; epoch: string }, null>(
  "keepOwnerEpoch",
  "change",
);

export interface OwnerRecipient {
  readonly machineId: string;
  readonly epoch: string;
  readonly credentialHash: string;
  readonly watchHash: string;
  readonly expiresAt: number;
}

export const readOwnerRecipient = operation<
  { host: string; repository: string; now: number },
  OwnerRecipient | null
>("readOwnerRecipient", "read");
