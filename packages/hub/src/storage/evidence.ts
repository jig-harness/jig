import { sql } from "drizzle-orm/sql";
import { digestBytes, failure, success } from "../recovery-log/integrity.ts";
import type {
  HostedRecoveryLog,
  RecoveryEvidence,
  RecoveryFence,
  RecoveryResult,
} from "../recovery-log/port.ts";
import {
  changed,
  first,
  HubStorageError,
  identifier,
  type Queries,
  readQuery,
  refuse,
  safeInteger,
  unchanged,
} from "./connection.ts";
import { storedEffect } from "./effects.ts";
import type { RecoveryMutation, RecoveryPurge } from "./recovered.ts";

export interface EffectEvidence {
  readonly reservationId: string;
  readonly revision: number;
  readonly bytes: Uint8Array;
}

/** The independent evidence object an effect's revisions belong to. */
export function effectEvidenceObject(reservationId: string) {
  return `effect:${identifier(reservationId)}`;
}

export function purgedThrough(tx: Queries, objectId: string) {
  return Number(
    first<{ through_rev: bigint }>(
      tx,
      sql`SELECT through_rev FROM applied_purge WHERE object_id=${objectId}`,
    )?.through_rev ?? 0n,
  );
}

/** The bytes a stored digest names, or undefined when they are purged or absent. */
export async function readVerifiedEvidence(
  db: Queries,
  log: HostedRecoveryLog,
  fence: RecoveryFence,
  serving: () => boolean,
  reference: Omit<RecoveryEvidence, "bytes">,
): Promise<RecoveryResult<Uint8Array | undefined>> {
  const { objectId, revision, digest } = reference;
  const purged = () => readQuery(() => purgedThrough(db, objectId)) >= revision;
  if (purged()) return success(undefined);
  const read = await log.readEvidence(fence, { objectId, revision });
  if (!read.ok) return read;
  if (!serving()) return failure("unavailable");
  if (purged() || !read.value) return success(undefined);
  if (
    read.value.objectId !== objectId ||
    read.value.revision !== revision ||
    read.value.digest !== digest ||
    digestBytes(read.value.bytes) !== digest
  )
    return failure("payload-digest-mismatch");
  return success(read.value.bytes);
}

export function evidenceOperations(
  mutate: RecoveryMutation,
  db: Queries,
  log: HostedRecoveryLog,
  fence: RecoveryFence,
  purge: RecoveryPurge,
  serving: () => boolean,
) {
  return {
    recordEffectEvidence(input: EffectEvidence) {
      const { reservationId } = input;
      const objectId = effectEvidenceObject(reservationId);
      const revision = safeInteger(
        input.revision,
        "effect evidence revision",
        1,
      );
      if (!(input.bytes instanceof Uint8Array))
        throw new HubStorageError(
          "invalid-input",
          "expected effect evidence bytes",
        );
      const bytes = new Uint8Array(input.bytes);
      const digest = digestBytes(bytes);
      return mutate(
        "work",
        [],
        (tx) => {
          if (purgedThrough(tx, objectId) >= revision)
            return refuse("evidence-purged");
          if (!storedEffect(tx, reservationId)) return refuse("not-found");
          const prior = first<{ revision: bigint; digest: string }>(
            tx,
            sql`
          SELECT revision,digest FROM effect_evidence WHERE p='work' AND reservation=${reservationId} ORDER BY revision DESC LIMIT 1`,
          );
          if (prior && Number(prior.revision) >= revision) {
            return Number(prior.revision) === revision &&
              prior.digest === digest
              ? unchanged
              : refuse("revision-conflict");
          }
          tx.run(
            sql`INSERT INTO effect_evidence VALUES ('work',${reservationId},${revision},${digest})`,
          );
          return changed;
        },
        { evidence: () => ({ objectId, revision, digest, bytes }) },
      );
    },
    async readEffectEvidence(reservationId: string, revision: number) {
      const objectId = effectEvidenceObject(reservationId);
      safeInteger(revision, "effect evidence revision", 1);
      if (!serving()) return failure("unavailable");
      const reference = readQuery(() =>
        first<{ digest: string }>(
          db,
          sql`
        SELECT digest FROM effect_evidence WHERE p='work' AND reservation=${reservationId} AND revision=${revision}`,
        ),
      );
      if (!reference) return success(undefined);
      return readVerifiedEvidence(db, log, fence, serving, {
        objectId,
        revision,
        digest: reference.digest,
      });
    },
    purgeEffectEvidence(reservationId: string, throughRevision: number) {
      safeInteger(throughRevision, "purge revision", 1);
      return purge(
        { objectId: effectEvidenceObject(reservationId), throughRevision },
        (tx) =>
          storedEffect(tx, reservationId) ? undefined : refuse("not-found"),
      );
    },
  };
}
