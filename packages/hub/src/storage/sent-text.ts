// Scope: the excerpt of a review reply or a pull request that a person may have
// to compare with what GitHub shows. It is effect evidence: its bytes are only
// in the independent store, from which they can be removed, and the log and the
// database keep their digest. It is the first evidence of its effect, before
// the words of whoever decides it, and it goes once nobody has to be asked.
import {
  SENT_TEXT,
  SENT_TEXT_LENGTH,
  SENT_TITLE_LENGTH,
  type SentText,
} from "@jig/protocol/sent-text";
import type { EffectTarget } from "@jig/protocol/contract";
import { type SQL, sql } from "drizzle-orm/sql";
import { digestBytes } from "../recovery-log/integrity.ts";
import type { HostedRecoveryLog, RecoveryFence } from "../recovery-log/port.ts";
import {
  changed,
  first,
  identifier,
  type Queries,
  readQuery,
  unchanged,
} from "./connection.ts";
import { opensPullRequest, storedEffect } from "./effects.ts";
import {
  evidenceObject,
  evidenceOperations,
  readVerifiedEvidence,
} from "./evidence.ts";
import { purgedThrough } from "./purged.ts";
import type { RecoveryMutation, RecoveryPurge } from "./recovered.ts";
import { canonicalJson, decidedNow, parseStoredJson } from "./records.ts";
import { checkedGenerationAndGrant, conflict, grantStale } from "./replay.ts";
import { type EffectSettlement, matchingEffect } from "./settlement.ts";

const REVISION = 1;
/** The most texts one call removes. */
const FORGOTTEN_AT_ONCE = 20;

type Effect = NonNullable<ReturnType<typeof storedEffect>>;

/** A person is asked about the effect, or may be soon. */
const isOpen = ({ status }: Effect) =>
  status === "possibly-sent" || status === "escalated";

const digestOf = (value: string) =>
  digestBytes(new TextEncoder().encode(value));

/** The digests that a write with a text of its own was reserved under. */
function reservedText({ effect_kind, target_body }: Effect) {
  if (effect_kind !== "forge.write") return undefined;
  const target = parseStoredJson(target_body) as EffectTarget;
  if (opensPullRequest(target)) return target;
  return "action" in target && target.action === "reply-thread"
    ? { titleDigest: undefined, bodyDigest: target.bodyDigest }
    : undefined;
}

/** Whether the effect sends such a text, and this one as far as it tells: a
 * part that is not the reserved one must be cut, and so reach its bound. */
function isTextOf(effect: Effect, { title, text, cut }: SentText) {
  const reserved = reservedText(effect);
  if (!reserved || (title === null) !== (reserved.titleDigest === undefined))
    return false;
  const shortened = [
    { part: text, digest: reserved.bodyDigest, bound: SENT_TEXT_LENGTH },
    {
      part: title ?? "",
      digest: reserved.titleDigest ?? digestOf(""),
      bound: SENT_TITLE_LENGTH,
    },
  ].filter(({ part, digest }) => digestOf(part) !== digest);
  // One less than the bound, where half of a character would have ended it.
  return (
    cut === shortened.length > 0 &&
    shortened.every(({ part, bound }) => part.length >= bound - 1)
  );
}

/** The writes that are settled and whose text is still there. The words of a
 * decision are the first evidence of an effect that has no text, and stay. */
const settledTexts = (db: Queries, only: SQL = sql``) =>
  db
    .all<{ id: string }>(
      sql`SELECT v.reservation AS id FROM effect_evidence AS v
        JOIN effect AS e ON e.p=v.p AND e.reservation=v.reservation
        WHERE v.p='work' AND v.revision=${REVISION} AND e.effect_kind='forge.write'
          AND e.status NOT IN ('possibly-sent','escalated')
          AND (e.status<>'operator-resolved' OR EXISTS (SELECT 1 FROM effect_evidence AS w
            WHERE w.p='work' AND w.reservation=v.reservation AND w.revision>${REVISION}))
          AND NOT EXISTS (SELECT 1 FROM applied_purge AS g WHERE g.object_id='effect:' || v.reservation)
          ${only}
        ORDER BY v.reservation LIMIT ${FORGOTTEN_AT_ONCE}`,
    )
    .map(({ id }) => id);

/** The evidence of effects, with the texts among it. */
export function effectEvidenceOperations(
  mutate: RecoveryMutation,
  db: Queries,
  log: HostedRecoveryLog,
  fence: RecoveryFence,
  purge: RecoveryPurge,
  serving: () => boolean,
  now: () => number,
) {
  const evidence = evidenceOperations(mutate, db, log, fence, purge, serving);
  return Object.assign(evidence, {
    /** Keep the text of a write that its host cannot settle. */
    recordSentText(
      input: Omit<EffectSettlement, "id" | "idempotencyKey"> & {
        readonly sent: SentText;
      },
    ) {
      const { reservationId, sent } = input;
      const objectId = evidenceObject(reservationId);
      const bytes = new TextEncoder().encode(canonicalJson(sent));
      const digest = digestBytes(bytes);
      return mutate(
        "work",
        ["directory"],
        (tx) => {
          if (!checkedGenerationAndGrant(tx, decidedNow(input, now)))
            return grantStale;
          const effect = matchingEffect(tx, input);
          if (!effect || !isOpen(effect)) return conflict("lease-lost");
          if (
            !isTextOf(effect, sent) ||
            purgedThrough(tx, objectId) >= REVISION
          )
            return conflict("reconciliation-proof-invalid");
          const kept = first<{ digest: string }>(
            tx,
            sql`SELECT digest FROM effect_evidence WHERE p='work' AND reservation=${reservationId} ORDER BY revision LIMIT 1`,
          );
          if (kept)
            return kept.digest === digest
              ? unchanged
              : conflict("reconciliation-proof-invalid");
          tx.run(
            sql`INSERT INTO effect_evidence VALUES ('work',${reservationId},${REVISION},${digest})`,
          );
          return changed;
        },
        { evidence: () => ({ objectId, revision: REVISION, digest, bytes }) },
      );
    },

    /** The text of a write that still waits: null when it is not known, and
     * undefined for a write that has none. */
    async readSentText(
      reservationId: string,
    ): Promise<SentText | null | undefined> {
      const id = identifier(reservationId);
      if (!serving()) return undefined;
      const digest = readQuery(() => {
        const effect = storedEffect(db, id);
        if (
          !effect ||
          !isOpen(effect) ||
          effect.invocation === null ||
          !reservedText(effect)
        )
          return undefined;
        const kept = first<{ digest: string }>(
          db,
          sql`SELECT digest FROM effect_evidence WHERE p='work' AND reservation=${id} AND revision=${REVISION}`,
        );
        return kept?.digest ?? null;
      });
      if (!digest) return digest === null ? null : undefined;
      const read = await readVerifiedEvidence(db, log, fence, serving, {
        objectId: evidenceObject(id),
        revision: REVISION,
        digest,
      });
      if (!read.ok || !read.value) return null;
      const sent = SENT_TEXT(
        parseStoredJson(new TextDecoder().decode(read.value)),
        "sent text",
      );
      return sent.ok ? sent.value : null;
    },

    /** Remove the texts of writes that are settled. */
    async forgetSettledTexts(): Promise<void> {
      if (!serving()) return;
      for (const id of readQuery(() => settledTexts(db))) {
        const purged = await purge(
          { objectId: evidenceObject(id), throughRevision: REVISION },
          (tx) =>
            settledTexts(tx, sql`AND v.reservation=${id}`).length
              ? undefined
              : unchanged,
        );
        if (!purged.ok) return;
      }
    },
  });
}
