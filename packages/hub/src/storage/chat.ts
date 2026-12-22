// Scope: recovery-logged, fenced storage operations for `chat-link` directory
// records (`event_record` in `directory`) and composition with the Slack
// Socket Mode interaction journal (`chat-journal.ts`). Link erasures write
// durable purge markers so restoring an older backup cannot revive an erased or
// revoked link, while historical revisions of a reassigned chat identity are
// erased separately from the active binding.
import { sql } from "drizzle-orm/sql";
import {
  chatLinkEntity,
  type ChatIdentityLink,
  type ChatLinkKey,
  type RevokeChatLinkInput,
  type UpsertChatLinkInput,
  validateChatLinkKey,
  validateChatLinkPrincipal,
  validateUpsertChatLink,
} from "../core/chat/links.ts";
import { digestBytes } from "../recovery-log/integrity.ts";
import type { HostedRecoveryLog, RecoveryFence } from "../recovery-log/port.ts";
import { chatJournalOperations } from "./chat-journal.ts";
import {
  changed,
  first,
  type Queries,
  readQuery,
  unchanged,
} from "./connection.ts";
import { purgedThrough } from "./purged.ts";
import type { RecoveryMutation, RecoveryPurge } from "./recovered.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";

const DIRECTORY_PARTITION = "directory";
const CHAT_LINK_FAMILY = "chat-link";

export type ChatStorageResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: string };

const isString = (value: unknown): value is string => typeof value === "string";
const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === "string";
const isSafeMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function chatLinkPurgeObject(entity: string): string {
  return `chat-link:${digestBytes(new TextEncoder().encode(entity))}`;
}

function parseStoredLink(body: string): ChatIdentityLink | undefined {
  const parsed = parseStoredJson(body);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const r = parsed as Record<string, unknown>;
  const stringsOk =
    isString(r.workspaceId) &&
    isNullableString(r.enterpriseId) &&
    isString(r.chatUserId) &&
    isString(r.forgeLogin) &&
    isString(r.principalId);
  const timesOk =
    isSafeMs(r.linkedAtMs) &&
    (r.revokedAtMs === null || isSafeMs(r.revokedAtMs));
  if (!stringsOk || !timesOk) return undefined;
  return {
    workspaceId: r.workspaceId as string,
    enterpriseId: r.enterpriseId as string | null,
    chatUserId: r.chatUserId as string,
    forgeLogin: r.forgeLogin as string,
    principalId: r.principalId as string,
    linkedAtMs: r.linkedAtMs as number,
    revokedAtMs: r.revokedAtMs as number | null,
  };
}

export function chatOperations(
  mutate: RecoveryMutation,
  read: Queries,
  purge: RecoveryPurge,
  serving: () => boolean,
  log: HostedRecoveryLog,
  fence: RecoveryFence,
) {
  function latestVisibleLink(
    db: Queries,
    entity: string,
  ):
    | {
        readonly ok: true;
        readonly link?: ChatIdentityLink;
        readonly revision: number;
      }
    | { readonly ok: false; readonly code: "corrupt-link" } {
    const purged = purgedThrough(db, chatLinkPurgeObject(entity));
    const row = first<{ revision: bigint; body: string }>(
      db,
      sql`SELECT revision,body FROM event_record
        WHERE p=${DIRECTORY_PARTITION} AND family=${CHAT_LINK_FAMILY} AND entity=${entity}
        ORDER BY revision DESC LIMIT 1`,
    );
    if (!row) return { ok: true, revision: purged };
    const revision = Number(row.revision);
    if (revision <= purged) return { ok: true, revision: purged };
    const parsed = parseStoredLink(row.body);
    if (parsed === undefined) return { ok: false, code: "corrupt-link" };
    return { ok: true, link: parsed, revision };
  }

  async function eraseEntity(
    entity: string,
  ): Promise<ChatStorageResult<boolean>> {
    if (!serving()) return { ok: false, code: "recovery-paused" };
    const purgeId = chatLinkPurgeObject(entity);
    const maxRow = readQuery(() =>
      first<{ max_rev: bigint | null }>(
        read,
        sql`SELECT MAX(revision) AS max_rev FROM event_record
          WHERE p=${DIRECTORY_PARTITION} AND family=${CHAT_LINK_FAMILY} AND entity=${entity}`,
      ),
    );
    const maxRev =
      maxRow?.max_rev === null || maxRow?.max_rev === undefined
        ? 0
        : Number(maxRow.max_rev);
    if (maxRev === 0) return { ok: true, value: false };
    const purged = await purge(
      { objectId: purgeId, throughRevision: maxRev },
      () => undefined,
    );
    if (!purged.ok) return { ok: false, code: purged.code };
    const removed = await mutate(DIRECTORY_PARTITION, [], (tx) => {
      const existing = first<{ count: bigint }>(
        tx,
        sql`SELECT COUNT(*) AS count FROM event_record
          WHERE p=${DIRECTORY_PARTITION} AND family=${CHAT_LINK_FAMILY}
            AND entity=${entity} AND revision<=${maxRev}`,
      );
      if (!existing || existing.count === 0n) {
        return { ...unchanged, value: false };
      }
      tx.run(
        sql`DELETE FROM event_record
          WHERE p=${DIRECTORY_PARTITION} AND family=${CHAT_LINK_FAMILY}
            AND entity=${entity} AND revision<=${maxRev}`,
      );
      return { ...changed, value: true };
    });
    if (!removed.ok) return { ok: false, code: removed.code };
    return { ok: true, value: removed.value };
  }

  async function eraseEntityForPrincipal(
    entity: string,
    principalId: string,
  ): Promise<ChatStorageResult<boolean>> {
    if (!serving()) return { ok: false, code: "recovery-paused" };
    const purgeId = chatLinkPurgeObject(entity);
    const snapshot = readQuery(() => {
      const purged = purgedThrough(read, purgeId);
      const rows = read.all<{ revision: bigint; binding: string }>(
        sql`SELECT revision,binding FROM event_record
          WHERE p=${DIRECTORY_PARTITION} AND family=${CHAT_LINK_FAMILY} AND entity=${entity}
          ORDER BY revision DESC`,
      );
      return {
        purged,
        rows: rows.map((row) => ({
          revision: Number(row.revision),
          binding: row.binding,
        })),
      };
    });
    const latest = snapshot.rows[0];
    if (latest === undefined) return { ok: true, value: false };
    const principalRows = snapshot.rows.filter(
      (row) => row.binding === principalId,
    );
    const newestPrincipalRow = principalRows[0];
    if (newestPrincipalRow === undefined) return { ok: true, value: false };

    const activeBelongsToPrincipal =
      latest.revision > snapshot.purged && latest.binding === principalId;
    const maxPrincipalRev = newestPrincipalRow.revision;

    let purgeThrough = 0;
    if (activeBelongsToPrincipal) {
      // Purge through the active revision owned by this principal; any newer
      // concurrent revision from another principal remains strictly above it.
      purgeThrough = latest.revision;
    } else {
      // Historical-only erasure: purge only a contiguous prefix of this
      // principal's revisions strictly below the oldest surviving revision of
      // another principal, so the current binding (and any restore of it) stays intact.
      const visibleOthers = snapshot.rows.filter(
        (row) => row.revision > snapshot.purged && row.binding !== principalId,
      );
      const oldestOtherRev = visibleOthers.at(-1)?.revision ?? 0;
      const candidateMax = principalRows
        .filter((row) => row.revision < latest.revision)
        .reduce((max, row) => Math.max(max, row.revision), 0);
      if (oldestOtherRev > 1 && candidateMax > 0) {
        purgeThrough = Math.min(candidateMax, oldestOtherRev - 1);
      }
    }

    if (purgeThrough > snapshot.purged) {
      const purged = await purge(
        { objectId: purgeId, throughRevision: purgeThrough },
        () => undefined,
      );
      if (!purged.ok) return { ok: false, code: purged.code };
    }

    const removed = await mutate(DIRECTORY_PARTITION, [], (tx) => {
      const currentLatest = first<{ revision: bigint; binding: string }>(
        tx,
        sql`SELECT revision,binding FROM event_record
          WHERE p=${DIRECTORY_PARTITION} AND family=${CHAT_LINK_FAMILY} AND entity=${entity}
          ORDER BY revision DESC LIMIT 1`,
      );
      if (currentLatest === undefined) return { ...unchanged, value: false };
      const ceiling =
        currentLatest.binding === principalId &&
        Number(currentLatest.revision) <= maxPrincipalRev
          ? Number(currentLatest.revision)
          : Math.min(maxPrincipalRev, Number(currentLatest.revision) - 1);
      if (ceiling <= 0) return { ...unchanged, value: false };
      const existing = first<{ count: bigint }>(
        tx,
        sql`SELECT COUNT(*) AS count FROM event_record
          WHERE p=${DIRECTORY_PARTITION} AND family=${CHAT_LINK_FAMILY}
            AND entity=${entity} AND binding=${principalId} AND revision<=${ceiling}`,
      );
      if (!existing || existing.count === 0n) {
        return { ...unchanged, value: false };
      }
      tx.run(
        sql`DELETE FROM event_record
          WHERE p=${DIRECTORY_PARTITION} AND family=${CHAT_LINK_FAMILY}
            AND entity=${entity} AND binding=${principalId} AND revision<=${ceiling}`,
      );
      return { ...changed, value: true };
    });
    if (!removed.ok) return { ok: false, code: removed.code };
    return { ok: true, value: removed.value };
  }

  const linkOps = {
    findChatLink(
      key: ChatLinkKey,
    ): ChatStorageResult<ChatIdentityLink | undefined> {
      const checked = validateChatLinkKey(key);
      if (!checked.ok) return { ok: false, code: "invalid-link" };
      if (!serving()) return { ok: false, code: "recovery-paused" };
      const entity = chatLinkEntity(checked.value);
      const found = readQuery(() => latestVisibleLink(read, entity));
      if (!found.ok) return found;
      return { ok: true, value: found.link };
    },

    async upsertChatLink(
      input: UpsertChatLinkInput,
    ): Promise<ChatStorageResult<ChatIdentityLink>> {
      const checked = validateUpsertChatLink(input);
      if (!checked.ok) return { ok: false, code: "invalid-link" };
      const link = checked.value;
      const entity = chatLinkEntity(link);
      const purgeId = chatLinkPurgeObject(entity);
      const written = await mutate(DIRECTORY_PARTITION, [], (tx) => {
        const latest = first<{ revision: bigint }>(
          tx,
          sql`SELECT revision FROM event_record
            WHERE p=${DIRECTORY_PARTITION} AND family=${CHAT_LINK_FAMILY} AND entity=${entity}
            ORDER BY revision DESC LIMIT 1`,
        );
        const floor = Math.max(
          latest ? Number(latest.revision) : 0,
          purgedThrough(tx, purgeId),
        );
        const nextRevision = floor + 1;
        tx.run(
          sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
            VALUES (${DIRECTORY_PARTITION},${CHAT_LINK_FAMILY},${entity},${nextRevision},${link.principalId},${link.linkedAtMs},${canonicalJson({ ...link })})`,
        );
        return { ...changed, value: link };
      });
      if (!written.ok) return { ok: false, code: written.code };
      return { ok: true, value: written.value };
    },

    async revokeChatLink(
      input: RevokeChatLinkInput,
    ): Promise<ChatStorageResult<boolean>> {
      const checked = validateChatLinkKey(input);
      if (!checked.ok) return { ok: false, code: "invalid-link" };
      if (!isSafeMs(input.revokedAtMs)) {
        return { ok: false, code: "invalid-link" };
      }
      const entity = chatLinkEntity(checked.value);
      const written = await mutate(DIRECTORY_PARTITION, [], (tx) => {
        const latest = latestVisibleLink(tx, entity);
        if (!latest.ok) {
          return { ...unchanged, value: latest };
        }
        if (latest.link === undefined) {
          return {
            ...unchanged,
            value: { ok: true as const, value: false },
          };
        }
        const nextLink: ChatIdentityLink = {
          ...latest.link,
          revokedAtMs: latest.link.revokedAtMs ?? input.revokedAtMs,
        };
        const nextRevision = latest.revision + 1;
        tx.run(
          sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
            VALUES (${DIRECTORY_PARTITION},${CHAT_LINK_FAMILY},${entity},${nextRevision},${nextLink.principalId},${input.revokedAtMs},${canonicalJson({ ...nextLink })})`,
        );
        return {
          ...changed,
          value: { ok: true as const, value: true },
        };
      });
      if (!written.ok) return { ok: false, code: written.code };
      return written.value;
    },

    async eraseChatLink(key: ChatLinkKey): Promise<ChatStorageResult<boolean>> {
      const checked = validateChatLinkKey(key);
      if (!checked.ok) return { ok: false, code: "invalid-link" };
      return eraseEntity(chatLinkEntity(checked.value));
    },

    async eraseChatPrincipal(
      principalId: string,
    ): Promise<ChatStorageResult<number>> {
      const checked = validateChatLinkPrincipal(principalId);
      if (!checked.ok) return { ok: false, code: "invalid-link" };
      if (!serving()) return { ok: false, code: "recovery-paused" };
      const entities = readQuery(() =>
        read
          .all<{ entity: string }>(
            sql`SELECT DISTINCT entity FROM event_record
              WHERE p=${DIRECTORY_PARTITION} AND family=${CHAT_LINK_FAMILY} AND binding=${checked.value}
              ORDER BY entity`,
          )
          .map((row) => row.entity),
      );
      let erased = 0;
      for (const entity of entities) {
        const result = await eraseEntityForPrincipal(entity, checked.value);
        if (!result.ok) return result;
        if (result.value) erased += 1;
      }
      return { ok: true, value: erased };
    },
  };

  return Object.assign(
    linkOps,
    chatJournalOperations(mutate, read, purge, serving, log, fence),
  );
}
