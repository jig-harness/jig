// The evidence a host offers to settle an effect: a local burn attestation it
// signed over its journal, or a bare read that proves nothing.

import { generateKeyPairSync, sign } from "node:crypto";
import { journalGenesis } from "../../../packages/protocol/src/effect-journal.ts";
import type { LocalBurnAttestation } from "../../../packages/protocol/src/contract/entry.ts";
import {
  chainLink,
  initial,
  runner,
} from "../../design/hub-storage-recovery-fixture.ts";
import type { Link, Reserved } from "./host-peer.ts";
import { hex, hostIdOf } from "./identifiers.ts";

type BurnBytes = (
  fields: Omit<LocalBurnAttestation, "signature">,
) => Uint8Array;

const journalOf = (host: number) => ({
  instanceId: initial.instanceId,
  hostId: hostIdOf(host),
  incarnation: runner.boot,
});

/** The journal entry a host writes before it asks to consume, after the newest
    entry the Hub has accepted from it. */
export const consumePending = (
  host: number,
  reservation: number,
  invocation: number,
  tip?: Link,
): Link =>
  chainLink(
    (tip?.seq ?? 0) + 1,
    tip?.entryDigest ?? journalGenesis(journalOf(host)),
    "consume-pending",
    hex(reservation),
    hex(invocation),
  );

export class BurnEvidence {
  private readonly key = generateKeyPairSync("ed25519");
  private readonly bytes: BurnBytes;

  constructor(bytes: BurnBytes) {
    this.bytes = bytes;
  }

  get publicKey() {
    return this.key.publicKey;
  }

  /** What the host offers for a reservation under the named evidence. */
  proofFor(res: Reserved, invocation: number, evidence: string) {
    if (evidence === "bare-absence-read")
      return { kind: "bare-absence-read" } as unknown as LocalBurnAttestation;
    const link = res.pending ?? consumePending(res.host, res.id, invocation);
    return this.attestation(res, link);
  }

  private attestation(res: Reserved, link: Link): LocalBurnAttestation {
    const tip = res.burned ?? link;
    const fields: Omit<LocalBurnAttestation, "signature"> = {
      ...journalOf(res.host),
      kind: "local-burn-attestation",
      reservationId: link.reservationId,
      invocationId: link.invocationId,
      baseAnchorSeq: link.seq,
      baseAnchorDigest: link.entryDigest,
      anchoredTipSeq: link.seq,
      anchoredTipDigest: link.entryDigest,
      journalSeq: tip.seq,
      journalPrevDigest: link.entryDigest,
      checkpointKind: "os-monotonic-counter",
      checkpointSeq: tip.seq,
      checkpointTipDigest: tip.entryDigest,
      chainProof: res.burned ? [res.burned] : [],
      burnedAtMs: tip.recordedAtMs,
    };
    const signature = sign(
      null,
      this.bytes(fields),
      this.key.privateKey,
    ).toString("base64url");
    return { ...fields, signature };
  }
}
