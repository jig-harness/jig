// Scope: the source bindings this Hub keeps itself, for an owner that has no
// registry (OP-ID-11): which repositories and tracker teams it works, and
// whether the operator has confirmed since the last restore that no other Hub
// works them. Each version is the record a registry would hold, linked to the
// one before it, so a later move into a registry keeps generation and history.
import { sql } from "drizzle-orm/sql";
import { nextRecord } from "../core/source-bindings/changes.ts";
import {
  type ModeRecord,
  sameTargetRepository,
  serializeModeRecord,
  type TrackerBinding,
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
import { inFlight } from "./merge-branch.ts";
import type { RecoveryMutation } from "./recovered.ts";
import { canonicalJson, decidedNow, parseStoredJson } from "./records.ts";
import type { ExclusiveTarget } from "./work.ts";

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
  /** The repository that a team's issues are worked in, when one is mapped. */
  readonly trackerBinding?: TrackerBinding | undefined;
}

/** The namespace a registry would hold the source for: a forge account or a
 * tracker workspace, by its stable ID. */
const ownerOf = (subject: SourceSubject): string =>
  canonicalJson(
    subject.kind === "repository"
      ? [subject.kind, subject.forgeId, subject.ownerId]
      : [subject.kind, subject.trackerInstanceId],
  );

/** The ID that work and grants name the source by. */
const idOf = (subject: SourceSubject): string =>
  subject.kind === "repository" ? subject.repoId : subject.trackerNamespace;

/** The one name of a source among those of every forge and tracker. */
export const sourceId = (sourceInstanceId: string, id: string): string =>
  canonicalJson([sourceInstanceId, id]);

export const subjectId = (subject: SourceSubject): string =>
  sourceId(
    subject.kind === "repository" ? subject.forgeId : subject.trackerInstanceId,
    idOf(subject),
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

/** Whether one of these repositories or teams may start nothing now, because
 * this store says so: its binding was removed, or its owner is not confirmed
 * since a restore. One that the store never bound is not judged. */
function heldBack(
  db: Queries,
  isMeant: (subject: SourceSubject) => boolean,
  epoch: number,
) {
  return latestEvents<StoredBinding>(db, BINDING).some(
    ({ subject, record }) =>
      isMeant(subject) &&
      (!isBound(record) ||
        !inEpoch(readOwner(db, ownerOf(subject))?.record, epoch)),
  );
}

export type HeldSources = (db: Queries, ids: readonly string[]) => boolean;

/** The repositories and teams that work on these targets concerns. */
export const sourceIds = (targets: readonly ExclusiveTarget[]) =>
  targets.map((target) =>
    sourceId(
      target.sourceInstanceId,
      target.kind === "branch" ? target.repositoryId : target.workspaceId,
    ),
  );

/** The same of a recorded offer, from its work ID and its stored targets. */
export function offeredSources(
  workId: string,
  targets: readonly { readonly kind: string; readonly id: string }[],
): readonly string[] {
  const [, sourceInstanceId = "", namespace = ""] = workId.split(":");
  const branches = targets
    .filter(({ kind }) => kind === "branch")
    .map(({ id }) => {
      const [forgeId = "", repositoryId = ""] = parseStoredJson(id) as string[];
      return sourceId(forgeId, repositoryId);
    });
  return [sourceId(sourceInstanceId, namespace), ...branches];
}

/** Whether an offer for these repositories and teams has to wait. The caller asks inside the
 * decision that records the offer, because a source can be removed after it
 * was found bound. A source with a named registry is not judged here. */
export const heldSources =
  (epoch: number, registrySources: readonly string[] = []): HeldSources =>
  (db, ids) =>
    heldBack(
      db,
      (subject) => {
        const id = subjectId(subject);
        return ids.includes(id) && !registrySources.includes(id);
      },
      epoch,
    );

/** The same of a repository whose pull request the dashboard would merge. */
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
  return heldBack(
    db,
    (subject) =>
      subject.kind === "repository" && subject.repoId === repositoryId,
    epoch,
  );
}

/** Whether an offer, an attempt, an unsettled effect or a merge of the source is
 * still open. An attempt keeps its targets until its last effect settles, and a
 * merge that was handed over stays open until its outcome is known. */
function hasOpenWork(
  db: Queries,
  subject: SourceSubject,
  nowMs: number,
  epoch: number,
): boolean {
  const id = idOf(subject);
  /** A branch names its repository second, an assignment its workspace first. */
  const pulls = `pull:${subject.kind === "repository" ? subject.forgeId : ""}:${id}:`;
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
      UNION ALL
      SELECT 1 FROM merge_wish
        WHERE p='work' AND substr(pull_id,1,${pulls.length})=${pulls} AND ${inFlight(nowMs, epoch)}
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
    fieldsAt: (atMs: number) => Parameters<typeof nextRecord>[2],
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
      fieldsAt(atMs),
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
      const { subject, instanceId, actor, trackerBinding } = input;
      return mutate("directory", [], (db) => {
        const owner = readOwner(db, ownerOf(subject));
        if (owner && !inEpoch(owner.record, epoch))
          return refuse("person-required");
        const latest = readBinding(db, subject);
        // Work of the repository it was bound for may still be open.
        if (isBound(latest))
          return sameTargetRepository(
            latest?.trackerBinding?.targetRepository,
            trackerBinding?.targetRepository,
          )
            ? unchanged
            : refuse("stale-revision");
        const { nowMs } = decidedNow({ nowMs: 0 }, now);
        if (!owner) keepOwner(db, subject, actor, nowMs);
        keepBinding(db, input, nowMs, () => ({
          mode: "managed",
          pinnedInstanceId: instanceId,
          ...(trackerBinding ? { trackerBinding } : {}),
        }));
        return changed;
      });
    },
    /** End a binding, once nothing of the source is open. */
    removeSource(input: SourceBindingChange): Promise<Decision> {
      const { subject, actor } = input;
      return mutate("directory", ["work"], (db) => {
        if (!isBound(readBinding(db, subject))) return refuse("not-found");
        const { nowMs } = decidedNow({ nowMs: 0 }, now);
        if (hasOpenWork(db, subject, nowMs, epoch))
          return refuse("exclusive-target-conflict");
        keepBinding(db, input, nowMs, (drainedAtMs) => ({
          mode: "unmanaged",
          pinnedInstanceId: null,
          drainedRemoval: { authorizedBy: actor, drainedAtMs },
        }));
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
