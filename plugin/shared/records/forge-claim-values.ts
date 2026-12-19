/**
 * The fields of forge claims (`forge-claims.ts`): the takeover claim
 * (`drive-takeover-claim`) and the merge-ready announcement
 * (`drive-merge-ready`), each field with its JSON type, which claims carry it
 * and what it means to a reader. Their readers validate against the shape
 * descriptions beside them (`forge-claim-shapes.ts`); the Jig Protocol's
 * chapter on forge claims (`plugin/protocol/forge-claims.md`) is generated
 * from both.
 *
 * Nothing here imports anything, so the chapter's generator reads the tables
 * without loading the drive.
 */

/** A value of one of the tables, with what it means to a reader that meets it. */
export interface ForgeClaimValue {
  readonly meaning: string;
}

/**
 * Which claims of a kind carry a field: every one, or some.
 */
export type ClaimCarried = "always" | "sometimes";

/** One field of a claim's record, beside the record envelope's own. */
export interface ForgeClaimField extends ForgeClaimValue {
  /** The JSON type of the field's value. */
  readonly type: "string" | "integer" | "boolean" | "object" | "string[]";
  /** Whether `null` is a value the field may carry. */
  readonly nullable?: true;
  readonly carried: ClaimCarried;
}

/**
 * The takeover claim's fields. `generation` is the envelope's own field,
 * listed because the claim always carries it and its key repeats it.
 */
export const TAKEOVER_CLAIM_FIELDS = {
  generation: {
    type: "integer",
    carried: "always",
    meaning:
      "The ledger generation the claimant read before it claimed: the claim's key is `takeover:<generation>`, and of the trusted claims on one generation the earliest wins.",
  },
  actor: {
    type: "string",
    carried: "always",
    meaning:
      "The claiming driver's session, as the drive ledger names its driver: the driver that takes the drive over.",
  },
  clone: {
    type: "string",
    carried: "always",
    meaning:
      "The clone the claiming driver runs in: a driver that finds a claim in force from another clone stops at its next check, at most one ledger beat later.",
  },
  beatSeconds: {
    type: "integer",
    carried: "sometimes",
    meaning:
      "How often, in seconds, the claiming driver will renew its ledger's heartbeat. A claim that names it and whose owner never writes the ledger lapses after three of those beats; a claim without it keeps the long lease window.",
  },
} as const satisfies Readonly<Record<string, ForgeClaimField>>;

/** The merge-ready announcement carries no field beside the envelope's: its key names the head. */
const MERGE_READY_FIELDS = {} as const satisfies Readonly<
  Record<string, ForgeClaimField>
>;

/** Each claim's fields, by its kind's name in the records registry. */
export const FORGE_CLAIM_FIELDS = {
  "drive-takeover-claim": TAKEOVER_CLAIM_FIELDS,
  "drive-merge-ready": MERGE_READY_FIELDS,
} as const satisfies Readonly<
  Record<string, Readonly<Record<string, ForgeClaimField>>>
>;

export type ForgeClaimKindName = keyof typeof FORGE_CLAIM_FIELDS;
