// Scope: the source bindings this Hub keeps itself, for an owner that has no
// registry (OP-ID-11): which repositories and tracker teams it works, and
// whether the operator has confirmed since the last restore that no other Hub
// works them. Each version is the record a registry would hold, linked to the
// one before it, so a later move into a registry keeps generation and history.
import { sql } from "drizzle-orm/sql";
import { nextRecord } from "../core/source-bindings/changes.ts";
import {
  type ModeRecord,
  serializeModeRecord,
} from "../core/source-bindings/mode-record.ts";
import {
  type SourceSubject,
  subjectKey,
} from "../core/source-bindings/subjects.ts";
import { digestBytes } from "../recovery-log/integrity.ts";
import {
  changed,
  type Decision,
  first,
  type Queries,
  readQuery,
  refuse,
  unchanged,
} from "./connection.ts";
import {
  insertEvent,
  latestEvent,
  latestEvents,
} from "./enrollment-records.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { canonicalJson, decidedNow } from "./records.ts";

const BINDING = "source-binding";
const OWNER = "source-owner";

/** One version of a source's binding. */
interface StoredBinding {
  readonly version: 1;
  readonly subject: SourceSubject;
  readonly record: ModeRecord;
  readonly actor: string;
}

/** An owner whose bindings are here, and the recovery epoch the operator last
 * spoke for it in. A restore starts the next epoch, which ends that. */
interface StoredOwner {
  readonly version: 1;
  readonly owner: string;
  readonly recoveryEpoch: number;
  readonly actor: string;
}

/** What the store says of a source whose owner has its bindings here. */
export interface StoredSource {
  /** False from a restore until the operator confirms the owner. */
  readonly confirmed: boolean;
  /** The latest version. A source that was never bound has none. */
  readonly record: ModeRecord | undefined;
}

export interface SourceBindingChange {
  readonly subject: SourceSubject;
  readonly instanceId: string;
  readonly actor: string;
}

/** The namespace a registry would hold the source for: a forge account or a
 * tracker workspace, by its stable ID. */
const ownerOf = (subject: SourceSubject): string =>
  canonicalJson(
    subject.kind === "repository"
      ? [subject.kind, subject.forgeId, subject.ownerId]
      : [subject.kind, subject.trackerInstanceId],
  );

const readOwner = (db: Queries, owner: string) =>
  latestEvent<StoredOwner>(db, OWNER, owner);

const readBinding = (db: Queries, subject: SourceSubject) =>
  latestEvent<StoredBinding>(db, BINDING, subjectKey(subject))?.record.record;

const isBound = (record: ModeRecord | undefined): boolean =>
  record?.mode === "managed";

/** The registry's digest of a record: the hex of its canonical line. */
const recordDigest = (record: ModeRecord): string =>
  digestBytes(new TextEncoder().encode(serializeModeRecord(record))).slice(
    "sha256:".length,
  );

const inEpoch = (stored: StoredOwner | undefined, epoch: number): boolean =>
  stored?.recoveryEpoch === epoch;

/** Whether a repository that this store bound may start nothing now: its
 * binding was removed, or its owner is not confirmed since a restore. One that
 * the store never bound, or whose binding a registry holds, is not judged. */
export function repositoryPaused(
  db: Queries,
  repositories: readonly {
    readonly repositoryId: string;
    readonly inRegistry?: boolean;
  }[],
  repositoryId: string,
  epoch: number,
): boolean {
  if (
    repositories.some(
      (known) => known.repositoryId === repositoryId && known.inRegistry,
    )
  )
    return false;
  return latestEvents<StoredBinding>(db, BINDING).some(
    ({ subject, record }) =>
      subject.kind === "repository" &&
      subject.repoId === repositoryId &&
      (!isBound(record) ||
        !inEpoch(readOwner(db, ownerOf(subject))?.record, epoch)),
  );
}

/** Whether an offer, an attempt or an unsettled effect of the source is still
 * open. An attempt keeps its targets until its last effect settles. */
function hasOpenWork(
  db: Queries,
  subject: SourceSubject,
  nowMs: number,
): boolean {
  const id =
    subject.kind === "repository" ? subject.repoId : subject.trackerNamespace;
  /** A branch names its repository second, an assignment its workspace first. */
  const names = (
    kind: string,
    target: string,
  ) => sql`${id}=CASE ${sql.raw(kind)}
    WHEN 'branch' THEN json_extract(${sql.raw(target)},'$[1]')
    ELSE json_extract(${sql.raw(target)},'$[0]') END`;
  return !!first(
    db,
    sql`SELECT 1 FROM exclusive_target
        WHERE p='work' AND ${names("resource_kind", "resource_id")}
      UNION ALL
      SELECT 1 FROM offer, json_each(offer.payload,'$.targets') AS target
        WHERE offer.p='work' AND offer.status='pending' AND offer.expires_ms>${nowMs}
          AND ${names("json_extract(target.value,'$.kind')", "json_extract(target.value,'$.id')")}
      LIMIT 1`,
  );
}

/** What anyone may ask of the store, also of a backup that is not open yet. */
export function sourceBindingReads(read: Queries) {
  return {
    /** Undefined for a source whose owner has no binding here. */
    storedSource: (
      subject: SourceSubject,
      epoch: number,
    ): StoredSource | undefined =>
      readQuery(() => {
        const owner = readOwner(read, ownerOf(subject));
        return (
          owner && {
            confirmed: inEpoch(owner.record, epoch),
            record: readBinding(read, subject),
          }
        );
      }),
  };
}

export function sourceBindingOperations(
  mutate: RecoveryMutation,
  epoch: number,
  now: () => number,
) {
  function keepOwner(
    db: Queries,
    subject: SourceSubject,
    actor: string,
    nowMs: number,
  ) {
    const owner = ownerOf(subject);
    const revision = (readOwner(db, owner)?.revision ?? 0) + 1;
    insertEvent(db, OWNER, owner, revision, owner, nowMs, {
      version: 1,
      owner,
      recoveryEpoch: epoch,
      actor,
    } satisfies StoredOwner);
  }

  function keepBinding(
    db: Queries,
    { subject, actor }: SourceBindingChange,
    nowMs: number,
    fields: Parameters<typeof nextRecord>[2],
  ) {
    const latest = readBinding(db, subject) ?? null;
    // The clock may have gone back since the last version, which stays first.
    const atMs = Math.max(nowMs, latest?.updatedAtMs ?? 0);
    const record = nextRecord(
      {
        binding: { authorityGeneration: latest?.authorityGeneration ?? 0 },
        latest,
        recordDigest: latest && recordDigest(latest),
      },
      atMs,
      fields,
    );
    insertEvent(
      db,
      BINDING,
      subjectKey(subject),
      record.authorityGeneration,
      ownerOf(subject),
      atMs,
      { version: 1, subject, record, actor } satisfies StoredBinding,
    );
  }

  return {
    /** Bind a source here. The owner's first one records the owner with it. */
    bindSource(input: SourceBindingChange): Promise<Decision> {
      const { subject, instanceId, actor } = input;
      return mutate("directory", [], (db) => {
        const owner = readOwner(db, ownerOf(subject));
        if (owner && !inEpoch(owner.record, epoch))
          return refuse("person-required");
        if (isBound(readBinding(db, subject))) return unchanged;
        const { nowMs } = decidedNow({ nowMs: 0 }, now);
        if (!owner) keepOwner(db, subject, actor, nowMs);
        keepBinding(db, input, nowMs, {
          mode: "managed",
          pinnedInstanceId: instanceId,
        });
        return changed;
      });
    },
    /** End a binding, once nothing of the source is open. */
    removeSource(input: SourceBindingChange): Promise<Decision> {
      const { subject, actor } = input;
      return mutate("directory", ["work"], (db) => {
        if (!isBound(readBinding(db, subject))) return refuse("not-found");
        const { nowMs } = decidedNow({ nowMs: 0 }, now);
        if (hasOpenWork(db, subject, nowMs))
          return refuse("exclusive-target-conflict");
        keepBinding(db, input, nowMs, {
          mode: "unmanaged",
          pinnedInstanceId: null,
          drainedRemoval: { authorizedBy: actor, drainedAtMs: nowMs },
        });
        return changed;
      });
    },
    /** The operator says that no other Hub works for the source's owner. */
    confirmSourceOwner(
      subject: SourceSubject,
      actor: string,
    ): Promise<Decision> {
      return mutate("directory", [], (db) => {
        const owner = readOwner(db, ownerOf(subject));
        if (!owner) return refuse("not-found");
        if (inEpoch(owner.record, epoch)) return unchanged;
        const { nowMs } = decidedNow({ nowMs: 0 }, now);
        keepOwner(db, subject, actor, nowMs);
        return changed;
      });
    },
  };
}
