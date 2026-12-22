// The controlled peer of a storage replay: the host and the network between it
// and the Hub. It decides what a host does with a receipt (handoff, launch,
// burn) from its own bookkeeping and the stored effect status; it never reads
// the model.

import type { AdmissionReceipt } from "../../../packages/hub/src/storage/index.ts";
import { chainLink } from "../../design/hub-storage-recovery-fixture.ts";

type Journal = "undecided" | "handoff-started" | "burned-unused";
export type Link = ReturnType<typeof chainLink>;

export interface Claim {
  host: number;
  attempt: number;
  workId: string;
  leaseId: string;
  grantRevision: number;
}

export interface Reserved extends Claim {
  id: number;
  effectKind: "launch" | "external-write";
  pending?: Link;
  burned?: Link;
  journal: Journal;
  invocation?: number;
  receipt?: AdmissionReceipt;
  delivered: boolean;
  ready: boolean;
  dead: boolean;
}

/** Receipts signed, handoffs recorded and launches made so far. */
export interface PeerCounts {
  receipts: number;
  handoffs: number;
  launches: number;
}

export class HostPeer {
  readonly reservations = new Map<number, Reserved>();
  readonly counts: PeerCounts = { receipts: 0, handoffs: 0, launches: 0 };
  private readonly statusOf: (id: number) => string | undefined;

  constructor(statusOf: (id: number) => string | undefined) {
    this.statusOf = statusOf;
  }

  loseReply(id: number) {
    const res = this.reservations.get(id);
    if (res) res.delivered = false;
  }

  hostCrash(host: number) {
    for (const res of this.reservations.values())
      if (res.host === host) {
        res.dead = true;
        res.delivered = false;
        res.ready = false;
      }
  }

  recordHandoff(id: number): boolean {
    const res = this.reservations.get(id);
    if (!res?.delivered || res.dead || res.journal !== "undecided")
      return false;
    const status = this.statusOf(id);
    if (status !== "possibly-started" && status !== "possibly-sent")
      return false;
    res.journal = "handoff-started";
    res.ready = true;
    this.counts.handoffs += 1;
    return true;
  }

  /** What a host does with a launch: "launched", or why it cannot. */
  launch(id: number): "launched" | "no-continuation" | "no-invocation" {
    const res = this.reservations.get(id);
    if (res && res.effectKind !== "launch") return "no-invocation";
    if (!res?.ready || this.statusOf(id) !== "possibly-started")
      return "no-continuation";
    res.ready = false;
    this.counts.launches += 1;
    return "launched";
  }

  burn(id: number, invocation: number): boolean {
    const res = this.reservations.get(id);
    if (
      !res?.pending ||
      res.journal !== "undecided" ||
      res.invocation !== invocation
    )
      return false;
    res.journal = "burned-unused";
    res.ready = false;
    res.burned = chainLink(
      res.pending.seq + 1,
      res.pending.entryDigest,
      "burned-unused",
      res.pending.reservationId,
      res.pending.invocationId,
    );
    return true;
  }
}
