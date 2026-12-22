// Scope: recovery-logged, fenced storage operations for `chat-link` directory
// records (`event_record` in `directory`) and composition with the Slack
// Socket Mode interaction journal (`chat-journal.ts`). New `chat-link` rows
// keep opaque hashed entity keys and empty bindings in `event_record` (and thus
// in immutable `recovery_payload`), storing all identifying link fields strictly
// in erasable `recovery_evidence`. Legacy plaintext `main`-format rows remain
// readable for upgrade replay, revocation, and erasure.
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
import type {
  HostedRecoveryLog,
  RecoveryEvidence,
  RecoveryFence,
} from "../recovery-log/port.ts";
import { chatJournalOperations } from "./chat-journal.ts";
import {
  changed,
  first,
  type Queries,
  readQuery,
  unchanged,
} from "./connection.ts";
import { readVerifiedEvidence } from "./evidence.ts";
import { purgedThrough } from "./purged.ts";
import type { RecoveryMutation, RecoveryPurge } from "./recovered.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";

const DIRECTORY_PARTITION = "directory";
const CHAT_LINK_FAMILY = "chat-link";
const CHAT_LINK_VERSION = 2;

type ChatStorageResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: string };

interface RawLinkRow {
  entity: string;
  revision: bigint;
  binding: string;
  body: string;
}

interface LinkEvidencePointer {
  readonly v: typeof CHAT_LINK_VERSION;
  readonly evidenceRev: number;
  readonly evidenceDigest: string;
}

const isString = (value: unknown): value is string => typeof value === "string";
const isNullableString = (value: unknown): value is string | null =>
  value === null || typeof value === "string";
const isSafeMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function chatLinkObject(entity: string): string {
  return `chat-link:${digestBytes(new TextEncoder().encode(entity))}`;
}

const isHashedEntity = (entity: string): boolean =>
  entity.startsWith("chat-link:");

const purgeIdOf = (entity: string): string =>
  isHashedEntity(entity) ? entity : chatLinkObject(entity);

function parseLinkPointer(body: string): LinkEvidencePointer | undefined {
  const parsed = parseStoredJson(body);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const r = parsed as Record<string, unknown>;
  if (
    r.v !== CHAT_LINK_VERSION ||
    typeof r.evidenceRev !== "number" ||
    !Number.isSafeInteger(r.evidenceRev) ||
    r.evidenceRev < 1 ||
    typeof r.evidenceDigest !== "string" ||
    r.evidenceDigest.length === 0
  ) {
    return undefined;
  }
  return {
    v: CHAT_LINK_VERSION,
    evidenceRev: r.evidenceRev,
    evidenceDigest: r.evidenceDigest,
  };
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

function encodeLinkEvidence(
  objectId: string,
  revision: number,
  link: ChatIdentityLink,
): RecoveryEvidence {
  const bytes = new TextEncoder().encode(canonicalJson({ ...link }));
  return { objectId, revision, digest: digestBytes(bytes), bytes };
}

function decodeLinkBytes(bytes: Uint8Array): ChatIdentityLink | undefined {
  try {
    const text = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes);
    return parseStoredLink(text);
  } catch (error) {
    if (error instanceof TypeError) return undefined;
    throw error;
  }
}

function groupRowsByEntity(
  rows: readonly RawLinkRow[],
): Map<string, RawLinkRow[]> {
  const byEntity = new Map<string, RawLinkRow[]>();
  for (const row of rows) {
    const list = byEntity.get(row.entity) ?? [];
    list.push(row);
    byEntity.set(row.entity, list);
  }
  return byEntity;
}

export function chatOperations(
  mutate: RecoveryMutation,
  read: Queries,
  purge: RecoveryPurge,
  serving: () => boolean,
  log: HostedRecoveryLog,
  fence: RecoveryFence,
) {
  async function hydrateLinkRow(row: RawLinkRow): Promise<
    ChatStorageResult<{
      readonly link?: ChatIdentityLink;
      readonly purged: boolean;
      readonly evidenceRev?: number;
    }>
  > {
    const purgeId = purgeIdOf(row.entity);
    const revision = Number(row.revision);
    if (revision <= readQuery(() => purgedThrough(read, purgeId))) {
      return { ok: true, value: { purged: true } };
    }
    const pointer = parseLinkPointer(row.body);
    if (pointer === undefined) {
      if (isHashedEntity(row.entity))
        return { ok: false, code: "corrupt-link" };
      const parsed = parseStoredLink(row.body);
      if (parsed === undefined) return { ok: false, code: "corrupt-link" };
      return { ok: true, value: { link: parsed, purged: false } };
    }
    if (pointer.evidenceRev <= readQuery(() => purgedThrough(read, purgeId))) {
      return { ok: true, value: { purged: true } };
    }
    const loaded = await readVerifiedEvidence(read, log, fence, serving, {
      objectId: purgeId,
      revision: pointer.evidenceRev,
      digest: pointer.evidenceDigest,
    });
    if (!loaded.ok) return { ok: false, code: "corrupt-link" };
    if (loaded.value === undefined) {
      if (
        readQuery(() => purgedThrough(read, purgeId)) >= pointer.evidenceRev
      ) {
        return { ok: true, value: { purged: true } };
      }
      return { ok: false, code: "corrupt-link" };
    }
    const link = decodeLinkBytes(loaded.value);
    if (link === undefined) return { ok: false, code: "corrupt-link" };
    return {
      ok: true,
      value: { link, purged: false, evidenceRev: pointer.evidenceRev },
    };
  }

  function latestRowFor(db: Queries, entity: string): RawLinkRow | undefined {
    return first<RawLinkRow>(
      db,
      sql`SELECT entity,revision,binding,body FROM event_record
        WHERE p=${DIRECTORY_PARTITION} AND family=${CHAT_LINK_FAMILY} AND entity=${entity}
        ORDER BY revision DESC LIMIT 1`,
    );
  }

  async function readCandidateLink(
    row: RawLinkRow | undefined,
    v2Purged: number,
    maxRev: number,
  ): Promise<
    ChatStorageResult<
      | {
          readonly link: ChatIdentityLink;
          readonly row: RawLinkRow;
          readonly evidenceRev?: number;
          readonly revision: number;
        }
      | undefined
    >
  > {
    if (row === undefined || Number(row.revision) <= v2Purged) {
      return { ok: true, value: undefined };
    }
    const hydrated = await hydrateLinkRow(row);
    if (!hydrated.ok) return hydrated;
    if (hydrated.value.link === undefined) {
      return { ok: true, value: undefined };
    }
    return {
      ok: true,
      value: {
        link: hydrated.value.link,
        row,
        ...(hydrated.value.evidenceRev === undefined
          ? {}
          : { evidenceRev: hydrated.value.evidenceRev }),
        revision: maxRev,
      },
    };
  }

  async function latestVisibleLink(rawEntity: string): Promise<
    ChatStorageResult<{
      readonly link?: ChatIdentityLink;
      readonly row?: RawLinkRow;
      readonly evidenceRev?: number;
      readonly revision: number;
    }>
  > {
    const objectId = chatLinkObject(rawEntity);
    const snapshot = readQuery(() => ({
      v2Purged: purgedThrough(read, objectId),
      v2Row: latestRowFor(read, objectId),
      legacyRow: latestRowFor(read, rawEntity),
    }));
    const v2Rev = snapshot.v2Row ? Number(snapshot.v2Row.revision) : 0;
    const legacyRev = snapshot.legacyRow
      ? Number(snapshot.legacyRow.revision)
      : 0;
    const maxRev = Math.max(v2Rev, legacyRev, snapshot.v2Purged);
    const v2 = await readCandidateLink(
      snapshot.v2Row,
      snapshot.v2Purged,
      maxRev,
    );
    if (!v2.ok) return v2;
    if (v2.value !== undefined) return { ok: true, value: v2.value };
    const legacy = await readCandidateLink(
      snapshot.legacyRow,
      snapshot.v2Purged,
      maxRev,
    );
    if (!legacy.ok) return legacy;
    return { ok: true, value: legacy.value ?? { revision: maxRev } };
  }

  async function eraseEntity(
    entity: string,
  ): Promise<ChatStorageResult<boolean>> {
    if (!serving()) return { ok: false, code: "recovery-paused" };
    const purgeId = purgeIdOf(entity);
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

  async function eraseMatchedEntity(
    entity: string,
    latest: RawLinkRow,
    purgedRev: number,
    matched: readonly RawLinkRow[],
    activeBelongsToPrincipal: boolean,
  ): Promise<ChatStorageResult<boolean>> {
    const purgeId = purgeIdOf(entity);
    const latestRev = Number(latest.revision);
    const maxMatchedRev = matched.reduce(
      (max, row) => Math.max(max, Number(row.revision)),
      0,
    );
    // When another principal holds the active (latest) revision, purge through
    // this principal's newest revision (strictly below latest) so every
    // historical revision of this principal is purged while active stays intact.
    const purgeThrough = activeBelongsToPrincipal
      ? latestRev
      : Math.min(maxMatchedRev, latestRev - 1);
    if (purgeThrough > purgedRev) {
      const purged = await purge(
        { objectId: purgeId, throughRevision: purgeThrough },
        () => undefined,
      );
      if (!purged.ok) return { ok: false, code: purged.code };
    }
    const matchedIds = new Set(matched.map((r) => Number(r.revision)));
    const removed = await mutate(DIRECTORY_PARTITION, [], (tx) => {
      const currentLatest = latestRowFor(tx, entity);
      if (currentLatest === undefined) return { ...unchanged, value: false };
      const currentLatestRev = Number(currentLatest.revision);
      const latestIsMatched =
        activeBelongsToPrincipal &&
        currentLatestRev === latestRev &&
        currentLatest.body === latest.body &&
        currentLatest.binding === latest.binding;
      const ceiling = latestIsMatched
        ? currentLatestRev
        : Math.min(maxMatchedRev, currentLatestRev - 1);
      if (ceiling <= 0) return { ...unchanged, value: false };
      let deleted = 0;
      for (const target of matched) {
        const rev = Number(target.revision);
        if (rev > ceiling || !matchedIds.has(rev)) continue;
        const current = first<{ body: string; binding: string }>(
          tx,
          sql`SELECT body,binding FROM event_record
            WHERE p=${DIRECTORY_PARTITION} AND family=${CHAT_LINK_FAMILY}
              AND entity=${entity} AND revision=${rev}`,
        );
        if (
          current === undefined ||
          current.body !== target.body ||
          current.binding !== target.binding
        ) {
          continue;
        }
        tx.run(
          sql`DELETE FROM event_record
            WHERE p=${DIRECTORY_PARTITION} AND family=${CHAT_LINK_FAMILY}
              AND entity=${entity} AND revision=${rev}`,
        );
        deleted += 1;
      }
      return deleted === 0
        ? { ...unchanged, value: false }
        : { ...changed, value: true };
    });
    if (!removed.ok) return { ok: false, code: removed.code };
    return { ok: true, value: removed.value };
  }

  function writeLinkRevision(
    objectId: string,
    rawEntity: string,
    link: ChatIdentityLink,
    occurredAtMs: number,
    guard?: (tx: Queries) => boolean,
  ) {
    let preparedEvidence: RecoveryEvidence | undefined;
    return mutate(
      DIRECTORY_PARTITION,
      [],
      (tx) => {
        if (guard !== undefined && !guard(tx)) {
          return { ...unchanged, value: undefined };
        }
        const latestV2 = latestRowFor(tx, objectId);
        const latestLegacy = latestRowFor(tx, rawEntity);
        const floor = Math.max(
          latestV2 ? Number(latestV2.revision) : 0,
          latestLegacy ? Number(latestLegacy.revision) : 0,
          purgedThrough(tx, objectId),
        );
        const nextRevision = floor + 1;
        preparedEvidence = encodeLinkEvidence(objectId, nextRevision, link);
        const body = canonicalJson({
          v: CHAT_LINK_VERSION,
          evidenceRev: nextRevision,
          evidenceDigest: preparedEvidence.digest,
        });
        tx.run(
          sql`INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
            VALUES (${DIRECTORY_PARTITION},${CHAT_LINK_FAMILY},${objectId},${nextRevision},${""},${occurredAtMs},${body})`,
        );
        return { ...changed, value: link };
      },
      { evidence: () => preparedEvidence },
    );
  }

  async function matchPrincipalRows(
    rows: readonly RawLinkRow[],
    purgedRev: number,
    principalId: string,
    latestRev: number,
  ): Promise<
    ChatStorageResult<{
      readonly matched: RawLinkRow[];
      readonly activeBelongsToPrincipal: boolean;
    }>
  > {
    const matched: RawLinkRow[] = [];
    let activeBelongsToPrincipal = false;
    for (const row of rows) {
      const rev = Number(row.revision);
      if (rev <= purgedRev) continue;
      const hydrated = await hydrateLinkRow(row);
      if (!hydrated.ok) return hydrated;
      const owner = hydrated.value.link?.principalId ?? row.binding;
      if (owner !== principalId) continue;
      matched.push(row);
      if (rev === latestRev) activeBelongsToPrincipal = true;
    }
    return { ok: true, value: { matched, activeBelongsToPrincipal } };
  }

  async function erasePrincipalEntity(
    entity: string,
    rows: readonly RawLinkRow[],
    principalId: string,
  ): Promise<ChatStorageResult<boolean>> {
    const latest = rows[0];
    if (latest === undefined) return { ok: true, value: false };
    const purgedRev = readQuery(() => purgedThrough(read, purgeIdOf(entity)));
    const found = await matchPrincipalRows(
      rows,
      purgedRev,
      principalId,
      Number(latest.revision),
    );
    if (!found.ok) return found;
    if (found.value.matched.length === 0) return { ok: true, value: false };
    return eraseMatchedEntity(
      entity,
      latest,
      purgedRev,
      found.value.matched,
      found.value.activeBelongsToPrincipal,
    );
  }

  const linkOps = {
    async findChatLink(
      key: ChatLinkKey,
    ): Promise<ChatStorageResult<ChatIdentityLink | undefined>> {
      const checked = validateChatLinkKey(key);
      if (!checked.ok) return { ok: false, code: "invalid-link" };
      if (!serving()) return { ok: false, code: "recovery-paused" };
      const found = await latestVisibleLink(chatLinkEntity(checked.value));
      if (!found.ok) return found;
      return { ok: true, value: found.value.link };
    },

    async upsertChatLink(
      input: UpsertChatLinkInput,
    ): Promise<ChatStorageResult<ChatIdentityLink>> {
      const checked = validateUpsertChatLink(input);
      if (!checked.ok) return { ok: false, code: "invalid-link" };
      const link = checked.value;
      const rawEntity = chatLinkEntity(link);
      const written = await writeLinkRevision(
        chatLinkObject(rawEntity),
        rawEntity,
        link,
        link.linkedAtMs,
      );
      if (!written.ok) return { ok: false, code: written.code };
      return { ok: true, value: link };
    },

    async revokeChatLink(
      input: RevokeChatLinkInput,
    ): Promise<ChatStorageResult<boolean>> {
      const checked = validateChatLinkKey(input);
      if (!checked.ok) return { ok: false, code: "invalid-link" };
      if (!isSafeMs(input.revokedAtMs)) {
        return { ok: false, code: "invalid-link" };
      }
      if (!serving()) return { ok: false, code: "recovery-paused" };
      const rawEntity = chatLinkEntity(checked.value);
      const objectId = chatLinkObject(rawEntity);
      const latest = await latestVisibleLink(rawEntity);
      if (!latest.ok) return latest;
      if (latest.value.link === undefined || latest.value.row === undefined) {
        return { ok: true, value: false };
      }
      const expectedRow = latest.value.row;
      const expectedEvRev = latest.value.evidenceRev;
      const nextLink: ChatIdentityLink = {
        ...latest.value.link,
        revokedAtMs: latest.value.link.revokedAtMs ?? input.revokedAtMs,
      };
      const written = await writeLinkRevision(
        objectId,
        rawEntity,
        nextLink,
        input.revokedAtMs,
        (tx) => {
          const purged = purgedThrough(tx, purgeIdOf(expectedRow.entity));
          if (purged >= (expectedEvRev ?? Number(expectedRow.revision))) {
            return false;
          }
          const current = latestRowFor(tx, expectedRow.entity);
          return (
            current !== undefined &&
            Number(current.revision) === Number(expectedRow.revision) &&
            current.body === expectedRow.body
          );
        },
      );
      if (!written.ok) return { ok: false, code: written.code };
      return { ok: true, value: written.value !== undefined };
    },

    async eraseChatLink(key: ChatLinkKey): Promise<ChatStorageResult<boolean>> {
      const checked = validateChatLinkKey(key);
      if (!checked.ok) return { ok: false, code: "invalid-link" };
      const rawEntity = chatLinkEntity(checked.value);
      const v2 = await eraseEntity(chatLinkObject(rawEntity));
      if (!v2.ok) return v2;
      const legacy = await eraseEntity(rawEntity);
      if (!legacy.ok) return legacy;
      return { ok: true, value: v2.value || legacy.value };
    },

    async eraseChatPrincipal(
      principalId: string,
    ): Promise<ChatStorageResult<number>> {
      const checked = validateChatLinkPrincipal(principalId);
      if (!checked.ok) return { ok: false, code: "invalid-link" };
      if (!serving()) return { ok: false, code: "recovery-paused" };
      const allRows = readQuery(() =>
        read.all<RawLinkRow>(
          sql`SELECT entity,revision,binding,body FROM event_record
            WHERE p=${DIRECTORY_PARTITION} AND family=${CHAT_LINK_FAMILY}
            ORDER BY entity,revision DESC`,
        ),
      );
      const byEntity = groupRowsByEntity(allRows);
      let erased = 0;
      for (const [entity, rows] of byEntity) {
        const result = await erasePrincipalEntity(entity, rows, checked.value);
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
