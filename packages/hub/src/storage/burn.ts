import { type KeyObject, verify } from "node:crypto";
import {
  isJournalChainEntry,
  isLocalBurnAttestation,
  type JournalChainEntry,
  type LocalBurnAttestation,
} from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { digestBytes, validDigest } from "../recovery-log/integrity.ts";
import {
  first,
  HubStorageError,
  type Queries,
  storedInteger,
} from "./connection.ts";
import { canonicalJson } from "./records.ts";

export const MAX_JOURNAL_PROOF_LINKS = 256;

export interface JournalIdentity {
  readonly instanceId: string;
  readonly hostId: string;
  readonly incarnation: string;
}

export interface BurnTip {
  readonly seq: number;
  readonly digest: string;
}

export type JournalLinkFields = Omit<JournalChainEntry, "entryDigest">;

export function canonicalDigest(value: unknown): string {
  return digestBytes(new TextEncoder().encode(canonicalJson(value)));
}

export function journalGenesis({
  instanceId,
  hostId,
  incarnation,
}: JournalIdentity): string {
  return canonicalDigest({
    instanceId,
    hostId,
    incarnation,
    kind: "journal-genesis",
  });
}

export function journalLinkDigest(fields: JournalLinkFields): string {
  return canonicalDigest(fields);
}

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

function verifySignature(proof: LocalBurnAttestation, key: KeyObject): boolean {
  if (key.type !== "public" || key.asymmetricKeyType !== "ed25519")
    return false;
  const signature = Buffer.from(proof.signature, "base64url");
  return (
    signature.length === 64 &&
    signature.toString("base64url") === proof.signature &&
    verify(null, burnAttestationBytes(proof), key, signature)
  );
}

function storedAnchor(tx: Queries, id: JournalIdentity, seq: number) {
  return first<{ tip_digest: string }>(
    tx,
    sql`
    SELECT tip_digest FROM burn_anchor WHERE p='work' AND host_id=${id.hostId} AND boot=${id.incarnation} AND seq=${seq}`,
  )?.tip_digest;
}

function anchor(tx: Queries, id: JournalIdentity, seq: number) {
  return (
    storedAnchor(tx, id, seq) ?? (seq === 0 ? journalGenesis(id) : undefined)
  );
}

export function liveBurnTip(tx: Queries, id: JournalIdentity): BurnTip {
  const row = first<{ seq: bigint; tip_digest: string }>(
    tx,
    sql`
    SELECT seq,tip_digest FROM burn_anchor WHERE p='work' AND host_id=${id.hostId} AND boot=${id.incarnation}
    ORDER BY seq DESC LIMIT 1`,
  );
  const genesis = journalGenesis(id);
  if (!row) return { seq: 0, digest: genesis };
  const seq = storedInteger(row.seq, "burn anchor sequence");
  if (!validDigest(row.tip_digest) || storedAnchor(tx, id, 0) !== genesis)
    throw new HubStorageError("invalid-database", "invalid stored burn anchor");
  return { seq, digest: row.tip_digest };
}

function verifyLinks(
  tx: Queries,
  id: JournalIdentity,
  base: BurnTip,
  tip: BurnTip,
  live: BurnTip,
  links: readonly JournalChainEntry[],
) {
  if (
    base.seq < 0 ||
    anchor(tx, id, base.seq) !== base.digest ||
    tip.seq - base.seq !== links.length
  )
    return false;
  const retained = new Map(
    tx
      .all<{ seq: bigint; tip_digest: string }>(sql`
      SELECT seq,tip_digest FROM burn_anchor WHERE p='work' AND host_id=${id.hostId} AND boot=${id.incarnation}
        AND seq>${base.seq} AND seq<=${Math.min(live.seq, tip.seq)} ORDER BY seq`)
      .map((row) => [Number(row.seq), row.tip_digest]),
  );
  let previous = base;
  for (const link of links) {
    if (!isJournalChainEntry(link)) return false;
    const { entryDigest, ...fields } = link;
    if (
      link.seq !== previous.seq + 1 ||
      link.prevDigest !== previous.digest ||
      entryDigest !== journalLinkDigest(fields) ||
      (link.seq <= live.seq && retained.get(link.seq) !== entryDigest)
    )
      return false;
    previous = { seq: link.seq, digest: entryDigest };
  }
  return previous.seq === tip.seq && previous.digest === tip.digest;
}

function validInvocationHistory(
  tx: Queries,
  id: JournalIdentity,
  links: readonly JournalChainEntry[],
): boolean {
  const pending = new Map<
    string,
    { reservation: string; entry_kind: string }
  >();
  for (const link of links) {
    const prior =
      pending.get(link.invocationId) ??
      first<{ reservation: string; entry_kind: string }>(
        tx,
        sql`
      SELECT reservation,entry_kind FROM journal_invocation WHERE p='work'
        AND host_id=${id.hostId} AND boot=${id.incarnation} AND invocation=${link.invocationId}`,
      );
    if (link.entryKind === "consume-pending") {
      if (prior) return false;
    } else if (
      prior?.entry_kind !== "consume-pending" ||
      prior.reservation !== link.reservationId
    )
      return false;
    pending.set(link.invocationId, {
      reservation: link.reservationId,
      entry_kind: link.entryKind,
    });
  }
  return true;
}

export function advanceBurnTip(
  tx: Queries,
  id: JournalIdentity,
  links: readonly JournalChainEntry[],
) {
  tx.run(
    sql`INSERT INTO burn_anchor VALUES ('work',${id.hostId},${id.incarnation},0,${journalGenesis(id)}) ON CONFLICT DO NOTHING`,
  );
  for (const link of links) {
    tx.run(
      sql`INSERT INTO burn_anchor VALUES ('work',${id.hostId},${id.incarnation},${link.seq},${link.entryDigest})`,
    );
    tx.run(sql`INSERT INTO journal_invocation VALUES ('work',${id.hostId},${id.incarnation},${link.invocationId},${link.reservationId},${link.entryKind})
      ON CONFLICT (p,host_id,boot,invocation) DO UPDATE SET entry_kind=excluded.entry_kind`);
  }
}

export function verifyJournalExtension(
  tx: Queries,
  id: JournalIdentity,
  proposed: BurnTip,
  extension: readonly JournalChainEntry[],
) {
  const live = liveBurnTip(tx, id);
  if (
    extension.length > MAX_JOURNAL_PROOF_LINKS ||
    proposed.seq - live.seq > MAX_JOURNAL_PROOF_LINKS
  )
    return { kind: "overflow" } as const;
  if (
    !validDigest(proposed.digest) ||
    !Number.isSafeInteger(proposed.seq) ||
    proposed.seq < 0
  )
    return { kind: "invalid" } as const;
  const known = anchor(tx, id, proposed.seq);
  const first = extension[0];
  if (!first) {
    return proposed.seq <= live.seq && proposed.digest === known
      ? ({ kind: "verified", tip: live, links: [] } as const)
      : ({ kind: "invalid" } as const);
  }
  const base = { seq: first.seq - 1, digest: first.prevDigest };
  const links = extension.filter(({ seq }) => seq > live.seq);
  if (
    !verifyLinks(tx, id, base, proposed, live, extension) ||
    !validInvocationHistory(tx, id, links)
  )
    return { kind: "invalid" } as const;
  return {
    kind: "verified",
    tip: proposed.seq > live.seq ? proposed : live,
    links,
  } as const;
}

export interface BurnBinding extends JournalIdentity {
  readonly reservationId: string;
  readonly invocationId: string;
}

function authenticBurnProof(
  proof: LocalBurnAttestation,
  binding: BurnBinding,
  key: KeyObject,
) {
  return (
    isLocalBurnAttestation(proof) &&
    proof.instanceId === binding.instanceId &&
    proof.hostId === binding.hostId &&
    proof.incarnation === binding.incarnation &&
    proof.reservationId === binding.reservationId &&
    proof.invocationId === binding.invocationId &&
    verifySignature(proof, key)
  );
}

function matchingBurnLink(
  link: JournalChainEntry | undefined,
  binding: BurnBinding,
  proof: LocalBurnAttestation,
) {
  return (
    link?.entryKind === "burned-unused" &&
    link.invocationId === binding.invocationId &&
    link.reservationId === binding.reservationId &&
    link.prevDigest === proof.journalPrevDigest &&
    link.recordedAtMs === proof.burnedAtMs
  );
}

export function verifyLocalBurn(
  tx: Queries,
  binding: BurnBinding,
  proof: LocalBurnAttestation,
  key: KeyObject,
) {
  const live = liveBurnTip(tx, binding);
  if (
    proof.chainProof?.length > MAX_JOURNAL_PROOF_LINKS ||
    proof.checkpointSeq - proof.baseAnchorSeq > MAX_JOURNAL_PROOF_LINKS
  )
    return { kind: "overflow" } as const;
  if (!authenticBurnProof(proof, binding, key))
    return { kind: "invalid" } as const;
  const base = { seq: proof.baseAnchorSeq, digest: proof.baseAnchorDigest };
  const checkpoint = {
    seq: proof.checkpointSeq,
    digest: proof.checkpointTipDigest,
  };
  const link = proof.chainProof[proof.journalSeq - base.seq - 1];
  const links = proof.chainProof.filter(({ seq }) => seq > live.seq);
  if (
    !matchingBurnLink(link, binding, proof) ||
    proof.anchoredTipSeq > checkpoint.seq ||
    anchor(tx, binding, proof.anchoredTipSeq) !== proof.anchoredTipDigest ||
    !verifyLinks(tx, binding, base, checkpoint, live, proof.chainProof) ||
    !validInvocationHistory(tx, binding, links)
  )
    return { kind: "invalid" } as const;
  if (checkpoint.seq < live.seq)
    return { kind: "overtaken", tip: live } as const;
  return { kind: "verified", tip: checkpoint, links } as const;
}
