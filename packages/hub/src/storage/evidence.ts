import { sql } from "drizzle-orm/sql";
import { digestBytes, failure, success } from "../recovery-log/integrity.ts";
import type {
  HostedRecoveryLog,
  RecoveryFence,
  RecoveryPurgeMarker,
} from "../recovery-log/port.ts";
import {
  changed,
  type Decision,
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
import type { RecoveryMutation } from "./recovered.ts";

export interface EffectEvidence {
  readonly reservationId: string;
  readonly revision: number;
  readonly bytes: Uint8Array;
}

function evidenceObject(reservationId: string) {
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

export function evidenceOperations(
  mutate: RecoveryMutation,
  db: Queries,
  log: HostedRecoveryLog,
  fence: RecoveryFence,
  purge: (
    reservationId: string,
    marker: RecoveryPurgeMarker,
  ) => Promise<Decision>,
  serving: () => boolean,
) {
  return {
    recordEffectEvidence(input: EffectEvidence) {
      const { reservationId } = input;
      const objectId = evidenceObject(reservationId);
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
        { evidence: { objectId, revision, digest, bytes } },
      );
    },
    async readEffectEvidence(reservationId: string, revision: number) {
      const objectId = evidenceObject(reservationId);
      safeInteger(revision, "effect evidence revision", 1);
      if (!serving()) return failure("unavailable");
      const purged = () =>
        readQuery(() => purgedThrough(db, objectId)) >= revision;
      if (purged()) return success(undefined);
      const reference = readQuery(() =>
        first<{ digest: string }>(
          db,
          sql`
        SELECT digest FROM effect_evidence WHERE p='work' AND reservation=${reservationId} AND revision=${revision}`,
        ),
      );
      if (!reference) return success(undefined);
      const read = await log.readEvidence(fence, { objectId, revision });
      if (!read.ok) return read;
      if (!serving()) return failure("unavailable");
      if (purged() || !read.value) return success(undefined);
      if (
        read.value.objectId !== objectId ||
        read.value.revision !== revision ||
        read.value.digest !== reference.digest ||
        digestBytes(read.value.bytes) !== reference.digest
      )
        return failure("payload-digest-mismatch");
      return success(read.value.bytes);
    },
    purgeEffectEvidence(reservationId: string, throughRevision: number) {
      safeInteger(throughRevision, "purge revision", 1);
      return purge(reservationId, {
        objectId: evidenceObject(reservationId),
        throughRevision,
      });
    },
  };
}
