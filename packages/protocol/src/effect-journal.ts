// Scope: the byte strings the hub and an execution host both compute for an
// effect: its digest, the links of the host's admission journal, and the text
// under a host's attestation that it never handed an effect over
// (design/hub-protocol/ordering-and-recovery.md, "Unified effect state machine").
import { createHash } from "node:crypto";
import type {
  EffectKind,
  EffectTarget,
  JournalChainEntry,
  LocalBurnAttestation,
} from "./contract/entry.ts";

export class NotCanonicalError extends Error {
  readonly code = "not-canonical";
}

/** JSON data with its object keys sorted by code unit. Anything else has no
 * stable text, and throws a NotCanonicalError. */
export function canonicalText(value: unknown): string {
  if (
    value === null ||
    typeof value === "boolean" ||
    (typeof value === "string" && value.isWellFormed()) ||
    (typeof value === "number" && Number.isSafeInteger(value))
  )
    return JSON.stringify(value);
  if (Array.isArray(value))
    return `[${Array.from(value, canonicalText).join(",")}]`;
  if (
    typeof value === "object" &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort((a, b) => (a < b ? -1 : Number(a > b)))
      .map((key) => `${canonicalText(key)}:${canonicalText(record[key])}`)
      .join(",")}}`;
  }
  throw new NotCanonicalError("expected canonical JSON data");
}

export const canonicalDigest = (value: unknown): string =>
  `sha256:${createHash("sha256").update(canonicalText(value)).digest("hex")}`;

/** What a reservation, its receipt and the effect itself are bound to. */
export const effectDigest = (effect: {
  readonly effectKind: EffectKind;
  readonly workId: string;
  readonly attempt: number;
  readonly target: EffectTarget;
}): string => {
  const { effectKind, workId, attempt, target } = effect;
  return canonicalDigest({ effectKind, workId, attempt, target });
};

/** One host incarnation's journal within one hub instance. */
export interface JournalIdentity {
  readonly instanceId: string;
  readonly hostId: string;
  readonly incarnation: string;
}

export type JournalLinkFields = Omit<JournalChainEntry, "entryDigest">;

export const journalGenesis = ({
  instanceId,
  hostId,
  incarnation,
}: JournalIdentity): string =>
  canonicalDigest({ instanceId, hostId, incarnation, kind: "journal-genesis" });

export const journalLinkDigest = (fields: JournalLinkFields): string =>
  canonicalDigest(fields);

export function burnAttestationBytes(
  proof: Omit<LocalBurnAttestation, "signature">,
): Uint8Array {
  return new TextEncoder().encode(
    [
      "jig-burn-v1",
      proof.instanceId,
      proof.hostId,
      proof.incarnation,
      proof.reservationId,
      proof.invocationId,
      proof.baseAnchorSeq,
      proof.baseAnchorDigest,
      proof.anchoredTipSeq,
      proof.anchoredTipDigest,
      proof.journalSeq,
      proof.journalPrevDigest,
      proof.checkpointKind,
      proof.checkpointSeq,
      proof.checkpointTipDigest,
      proof.burnedAtMs,
      "local-burn-unused",
    ].join("\n"),
  );
}
