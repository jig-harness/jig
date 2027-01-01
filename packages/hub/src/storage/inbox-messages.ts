// Scope: context messages in the Inbox (`inbox-message`, OP-EXT-12 writes,
// OP-EXT-13 reads). One entity per sender and idempotency key, in the work
// partition, bound to its repository in lower case so that a read of the
// repositories a grant covers, and a sender's posts there in the last hour,
// come from the index. The record and its log entry keep the short fields and
// a digest; the free text (the message, what an answer frees, where to answer)
// is sensitive evidence beside the log, purged when the message expires. A
// message is context only: nothing here touches a parked decision, an effect
// or what is eligible.
import { createHash } from "node:crypto";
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
  HubStorageError,
  identifier,
  type Queries,
  readQuery,
  refuse,
  safeInteger,
  unchanged,
} from "./connection.ts";
import { readVerifiedEvidence } from "./evidence.ts";
import type { RecoveryMutation, RecoveryPurge } from "./recovered.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";
import {
  appendEvent,
  decodeEvent,
  latestEvent,
  type StoredEvent,
} from "./source-events.ts";

const PARTITION = "work";
const FAMILY = "inbox-message";
const HOUR_MS = 3_600_000;
/** A message never changes, so its text has one revision. */
const REVISION = 1;
/** The most expired messages one call removes. */
const EXPIRE_BATCH = 50;
const SENDER = /^[A-Za-z0-9._:/@+-]{1,256}$/;

/** What the sender stated, as the protocol reads it. */
export interface InboxMessageTerms {
  readonly repoId: string;
  readonly workId: string | null;
  readonly kind: "message" | "question";
  readonly text: string;
  readonly dueAtMs: number | null;
  readonly frees: string | null;
  readonly device: "phone" | "computer" | null;
  readonly answerWhere: string | null;
}

export interface StoredInboxMessage extends InboxMessageTerms {
  readonly messageId: string;
  readonly sender: string;
  readonly postedAtMs: number;
}

/** What the record keeps: everything but the free text, and its digest. */
interface Kept {
  readonly sender: string;
  readonly repoId: string;
  readonly workId: string | null;
  readonly kind: "message" | "question";
  readonly dueAtMs: number | null;
  readonly device: "phone" | "computer" | null;
  readonly contentDigest: string;
}

type Content = Pick<InboxMessageTerms, "text" | "frees" | "answerWhere">;

/** The entity a sender's key names. Another sender's same key is another one. */
function inboxMessageId(sender: string, idempotencyKey: string): string {
  const digest = createHash("sha256")
    .update(`${sender}\0${idempotencyKey}`)
    .digest("hex");
  return `msg_${digest.slice(0, 32)}`;
}

/** Named by the post time too: a key used again after its message expired
 * names new text, never the purged object. */
const contentObject = (entity: string, postedAtMs: number) =>
  `inbox-message:${entity}:${postedAtMs}`;

/** The free text as the evidence stores it, and its digest. */
function encodeContent({ text, frees, answerWhere }: Content) {
  const bytes = new TextEncoder().encode(
    canonicalJson({ text, frees, answerWhere }),
  );
  return { bytes, digest: digestBytes(bytes) };
}

const nullableText = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

/** The text the digest named; damaged bytes are a damaged store. */
function decodeContent(bytes: Uint8Array): Content | undefined {
  const value = parseStoredJson(
    new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes),
  );
  if (typeof value !== "object" || value === null) return undefined;
  const { text, frees, answerWhere } = value as Readonly<
    Record<string, unknown>
  >;
  return typeof text === "string" &&
    nullableText(frees) &&
    nullableText(answerWhere)
    ? { text, frees, answerWhere }
    : undefined;
}

function keptOf(body: Readonly<Record<string, unknown>>): Kept {
  const { sender, repoId, workId, kind, dueAtMs, device, contentDigest } = body;
  if (
    typeof sender !== "string" ||
    typeof repoId !== "string" ||
    !nullableText(workId) ||
    (kind !== "message" && kind !== "question") ||
    (dueAtMs !== null && typeof dueAtMs !== "number") ||
    (device !== null && device !== "phone" && device !== "computer") ||
    typeof contentDigest !== "string"
  )
    throw new HubStorageError(
      "invalid-database",
      "invalid stored Inbox message",
    );
  return { sender, repoId, workId, kind, dueAtMs, device, contentDigest };
}

interface Row extends StoredEvent {
  readonly entity: string;
}

export function inboxMessageOperations(
  mutate: RecoveryMutation,
  read: Queries,
  now: () => number,
  log: HostedRecoveryLog,
  fence: RecoveryFence,
  purge: RecoveryPurge,
  serving: () => boolean,
) {
  /** The text of one record, undefined once purged. */
  async function contentOf(
    objectId: string,
    digest: string,
  ): Promise<RecoveryResult<Content | undefined>> {
    const bytes = await readVerifiedEvidence(read, log, fence, serving, {
      objectId,
      revision: REVISION,
      digest,
    });
    if (!bytes.ok || !bytes.value) return bytes as RecoveryResult<undefined>;
    const content = decodeContent(bytes.value);
    return content ? success(content) : failure("payload-digest-mismatch");
  }

  return {
    /** Keep a sender's message once per key. The same key with other terms is
     * refused, and so are a new question and a sender that posted its hourly
     * allowance to the repository. */
    async postInboxMessage(input: {
      readonly sender: string;
      readonly idempotencyKey: string;
      readonly terms: InboxMessageTerms;
      readonly maxPerHour: number;
      /** Whether the sender may still post, asked inside the decision. */
      readonly verify: () => boolean;
    }) {
      const { sender, terms } = input;
      if (!SENDER.test(sender))
        throw new HubStorageError("invalid-input", "invalid Inbox sender");
      identifier(input.idempotencyKey);
      const entity = inboxMessageId(sender, input.idempotencyKey);
      const content = encodeContent(terms);
      const kept: Kept = {
        sender,
        repoId: terms.repoId,
        workId: terms.workId,
        kind: terms.kind,
        dueAtMs: terms.dueAtMs,
        device: terms.device,
        contentDigest: content.digest,
      };
      let postedAtMs: number | undefined;
      let created = false;
      const decided = await mutate(
        PARTITION,
        [],
        (tx) => {
          if (!input.verify()) return refuse("grant-stale");
          const stored = latestEvent(tx, PARTITION, FAMILY, entity);
          if (stored) {
            if (canonicalJson(keptOf(stored.body)) !== canonicalJson(kept))
              return refuse("key-reused");
            postedAtMs = stored.occurredAtMs;
            return unchanged;
          }
          // A question belongs to a topic, where a person can answer it.
          if (terms.kind === "question")
            return { ok: true, changed: false, question: true } as const;
          const nowMs = safeInteger(now(), "Hub clock");
          const binding = terms.repoId.toLowerCase();
          const recent = tx.all<{ n: bigint }>(
            sql`SELECT count(*) AS n FROM event_record
              WHERE p=${PARTITION} AND family=${FAMILY} AND binding=${binding}
                AND occurred_ms>${nowMs - HOUR_MS}
                AND json_extract(body,'$.sender')=${sender}`,
          )[0];
          if (Number(recent?.n ?? 0) >= input.maxPerHour)
            return { ok: true, changed: false, limited: true } as const;
          appendEvent(tx, {
            partition: PARTITION,
            family: FAMILY,
            entity,
            binding,
            occurredAtMs: nowMs,
            body: { ...kept },
          });
          postedAtMs = nowMs;
          created = true;
          return changed;
        },
        {
          evidence: (): RecoveryEvidence | undefined =>
            created && postedAtMs !== undefined
              ? {
                  objectId: contentObject(entity, postedAtMs),
                  revision: REVISION,
                  ...content,
                }
              : undefined,
        },
      );
      if (!decided.ok) return decided;
      if ("limited" in decided)
        return { ok: false, code: "rate-limited" } as const;
      if ("question" in decided)
        return { ok: false, code: "question-refused" } as const;
      if (postedAtMs === undefined)
        throw new HubStorageError("invalid-database", "Inbox message not kept");
      return {
        ok: true,
        changed: decided.changed,
        message: { ...terms, messageId: entity, sender, postedAtMs },
      } as const;
    },

    /** The first `limit` messages posted after `afterMs` to any of
     * `repositories`, in the Inbox's order, and how many there are in all. A
     * message whose text was purged is left out. */
    async inboxMessages(
      repositories: readonly string[],
      afterMs: number,
      limit: number,
    ): Promise<
      RecoveryResult<{
        readonly messages: readonly StoredInboxMessage[];
        readonly total: number;
      }>
    > {
      if (!serving()) return failure("unavailable");
      if (repositories.length === 0) return success({ messages: [], total: 0 });
      const repos = JSON.stringify(
        repositories.map((repo) => repo.toLowerCase()),
      );
      // `by_binding` reads only the granted repositories' recent rows.
      const scope = sql`p=${PARTITION} AND family=${FAMILY}
        AND binding IN (SELECT value FROM json_each(${repos}))
        AND occurred_ms>${afterMs} AND revision=1`;
      const { rows, total } = readQuery(() => ({
        total: Number(
          read.all<{ n: bigint }>(
            sql`SELECT count(*) AS n FROM event_record WHERE ${scope}`,
          )[0]?.n ?? 0,
        ),
        rows: read.all<Row>(
          sql`SELECT entity,revision,occurred_ms,body FROM event_record
            WHERE ${scope}
            ORDER BY json_extract(body,'$.dueAtMs') IS NULL,
              json_extract(body,'$.dueAtMs'), occurred_ms, entity
            LIMIT ${limit}`,
        ),
      }));
      const messages: StoredInboxMessage[] = [];
      let purged = 0;
      for (const row of rows) {
        const { occurredAtMs, body } = decodeEvent(row);
        const { contentDigest, ...rest } = keptOf(body);
        const content = await contentOf(
          contentObject(row.entity, occurredAtMs),
          contentDigest,
        );
        if (!content.ok) return content;
        if (!content.value) {
          purged += 1;
          continue;
        }
        messages.push({
          ...rest,
          ...content.value,
          messageId: row.entity,
          postedAtMs: occurredAtMs,
        });
      }
      return success({ messages, total: total - purged });
    },

    /** Remove up to a batch of messages posted at or before `throughMs`.
     * Their text is purged first, so a record stays, and a later pass finds
     * it, until its text is gone from every recoverable copy. Only the very
     * message that was purged is removed, never a newer one under its key. */
    async expireInboxMessages(throughMs: number): Promise<number> {
      const expired = readQuery(() =>
        read.all<{ entity: string; occurred_ms: bigint }>(
          sql`SELECT entity,occurred_ms FROM event_record
            WHERE p=${PARTITION} AND family=${FAMILY}
              AND occurred_ms<=${throughMs}
            LIMIT ${EXPIRE_BATCH}`,
        ),
      );
      const purged: { entity: string; postedAtMs: number }[] = [];
      for (const { entity, occurred_ms } of expired) {
        const postedAtMs = Number(occurred_ms);
        const marker = {
          objectId: contentObject(entity, postedAtMs),
          throughRevision: REVISION,
        };
        if ((await purge(marker, () => undefined)).ok)
          purged.push({ entity, postedAtMs });
      }
      if (purged.length === 0) return 0;
      const removed = await mutate(PARTITION, [], (tx) => {
        for (const { entity, postedAtMs } of purged)
          tx.run(sql`DELETE FROM event_record
            WHERE p=${PARTITION} AND family=${FAMILY} AND entity=${entity}
              AND occurred_ms=${postedAtMs} AND occurred_ms<=${throughMs}`);
        return changed;
      });
      return removed.ok ? purged.length : 0;
    },
  };
}
