// Scope: the source bindings this Hub keeps itself, for an owner that has no
// registry (OP-ID-11): which repositories and tracker teams it works, and
// whether the operator has confirmed since the last restore that no other Hub
// works them. Each version is the record a registry would hold, linked to the
// one before it, so a move into a registry keeps generation and history. From
// that move on, the registry alone says who works the owner's sources.
import { type SQL, sql } from "drizzle-orm/sql";
import type { VerifiedBinding } from "../core/source-bindings/binding.ts";
import { nextRecord } from "../core/source-bindings/changes.ts";
import {
  followOn,
  type SourceHistory,
} from "../core/source-bindings/extension.ts";
import {
  confirmedRepositories,
  MAX_CONFIRMED_REPOSITORIES,
  type ModeRecord,
  confirmsRepository,
  serializeModeRecord,
  type TrackerBinding,
  withRepository,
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
  type ListenerStorageConfig,
  type Queries,
  readQuery,
  refuse,
  unchanged,
} from "./connection.ts";
import {
  eventsOf,
  insertEvent,
  latestEvent,
  latestEvents,
} from "./enrollment-records.ts";
import { inFlight } from "./merge-branch.ts";
import type { RecoveryMutation } from "./recovered.ts";
import {
  canonicalJson,
  decidedNow,
  parseStoredJson,
  startsWith,
} from "./records.ts";
import type { grantStale } from "./replay.ts";
import {
  currentGiveBack,
  type GiveBackState,
  keepGiveBack,
} from "./source-give-back.ts";
import type { ExclusiveTarget } from "./exclusive-target.ts";
import type { JiraEvidence } from "@jig/protocol/jira-claim";
import {
  type EvidenceBySource,
  afterWord,
  type FoundEvidence,
  isListed,
  isNews,
  jiraIssueOf,
  type JiraReporter,
  type KeptStop,
  type KeptStops,
  leasesGivenOut,
  newsFrom,
  reportedIssue,
  stopOf,
  withEvidence,
} from "./jira-evidence.ts";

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
  /** The bindings went into a registry, which alone answers for them. */
  readonly inRegistry?: true;
  /** By source, the other Hub that was seen at work there since `sinceMs`, when
   * the operator last spoke for the owner. Of a Jira project it names the reason
   * instead, and `evidence` has what shows it. */
  readonly otherHubs?: KeptStops;
  /** The evidence that the operator's last word covers although its time does
   * not say so. */
  readonly settled?: EvidenceBySource;
}

/** What the store says of a source whose owner has its bindings here. */
export interface StoredSource {
  /** False from a restore until the operator confirms the owner. */
  readonly confirmed: boolean;
  /** The latest version. A source that was never bound has none. */
  readonly record: ModeRecord | undefined;
  /** The owner's bindings are in a registry, so this store answers for none. */
  readonly inRegistry?: boolean;
  /** Another Hub that was seen at work there. Nothing starts until the operator
   * confirms the owner again. */
  readonly otherHub?: string;
  /** What stopped a Jira project, the first one first. */
  readonly evidence?: readonly FoundEvidence[];
  /** More evidence came than these pieces, and is not kept. */
  readonly hasUnlisted?: true;
  /** The operator gives the source back to another dispatcher, or has. */
  readonly giveBack?: GiveBackState;
  /** Which give-back that is. */
  readonly handoff?: number;
}

/** What keeps a Jira project stopped. */
export type EvidenceOf = (subject: SourceSubject) => KeptStop | undefined;

interface SourceBindingChange {
  readonly subject: SourceSubject;
  readonly instanceId: string;
  readonly actor: string;
  /** The repository that a team's issues are worked in, when one is mapped. */
  readonly trackerBinding?: TrackerBinding | undefined;
  /** A person confirms the repository of `trackerBinding` beside those that the
   * team is bound for already. */
  readonly addsRepository?: boolean | undefined;
}

/** The namespace a registry would hold the source for: a forge account or a
 * tracker workspace, by its stable ID. */
const ownerOf = (subject: SourceSubject): string =>
  canonicalJson(
    subject.kind === "repository"
      ? [subject.kind, subject.forgeId, subject.ownerId]
      : [subject.kind, subject.trackerInstanceId],
  );

/** The source instance that the source is part of. */
const instanceOf = (subject: SourceSubject): string =>
  subject.kind === "repository" ? subject.forgeId : subject.trackerInstanceId;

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

function historiesOf(db: Queries, owner: string): readonly SourceHistory[] {
  const histories = new Map<
    string,
    { subject: SourceSubject; records: ModeRecord[] }
  >();
  for (const { subject, record } of eventsOf<StoredBinding>(
    db,
    BINDING,
    owner,
  )) {
    const key = subjectKey(subject);
    const history = histories.get(key) ?? { subject, records: [] };
    history.records.push(record);
    histories.set(key, history);
  }
  return [...histories.values()];
}

const isBound = (record: ModeRecord | undefined): boolean =>
  record?.mode === "managed";

/** The registry's digest of a record: the hex of its canonical line. */
const recordDigest = (record: ModeRecord): string =>
  digestBytes(new TextEncoder().encode(serializeModeRecord(record))).slice(
    "sha256:".length,
  );

const inEpoch = (stored: StoredOwner | undefined, epoch: number): boolean =>
  stored?.recoveryEpoch === epoch;

const otherHubAt = (stored: StoredOwner | undefined, subject: SourceSubject) =>
  stored?.otherHubs?.seen[subjectKey(subject)];

/** Whether the store answers for the owner's source now. */
const answersFor = (
  stored: StoredOwner | undefined,
  subject: SourceSubject,
  epoch: number,
): boolean =>
  inEpoch(stored, epoch) && !stored?.inRegistry && !otherHubAt(stored, subject);

/** Whether one of these repositories or teams may start nothing now, because
 * this store says so: its binding was removed or is being given back, its owner
 * is not confirmed since a restore, another Hub was seen there, or its binding
 * went into a registry that the configuration does not name. One that the store
 * never bound is not judged. */
function heldBack(
  db: Queries,
  isMeant: (subject: SourceSubject) => boolean,
  epoch: number,
) {
  return latestEvents<StoredBinding>(db, BINDING).some(
    ({ subject, record }) =>
      isMeant(subject) &&
      (!isBound(record) ||
        currentGiveBack(db, subject, record) !== undefined ||
        !answersFor(readOwner(db, ownerOf(subject))?.record, subject, epoch)),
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

/** The same of a recorded offer, from the items it is about and its stored targets. */
export function offeredSources(
  items: readonly string[],
  targets: readonly { readonly kind: string; readonly id: string }[],
): readonly string[] {
  const about = items.map((item) => {
    const [, sourceInstanceId = "", namespace = ""] = item.split(":");
    return sourceId(sourceInstanceId, namespace);
  });
  const branches = targets
    .filter(({ kind }) => kind === "branch")
    .map(({ id }) => {
      const [forgeId = "", repositoryId = ""] = parseStoredJson(id) as string[];
      return sourceId(forgeId, repositoryId);
    });
  return [...about, ...branches];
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

/** Work of a source that was started and is still open. */
export interface OpenSourceWork {
  readonly kind: "attempt" | "merge";
  readonly workId: string;
}

/** The attempts and merges of the source that are still open. An attempt keeps
 * its targets until its last effect settles, and a merge that was handed over
 * stays open until its outcome is known. A waiting give-back asks this again and
 * again, so each part searches a primary key for the source's own rows. */
function startedWork(
  db: Queries,
  subject: SourceSubject,
  nowMs: number,
  epoch: number,
): readonly OpenSourceWork[] {
  const id = idOf(subject);
  /** The keys of `targetKey` that begin with these parts. */
  const targets = (kinds: SQL, ...parts: string[]) =>
    sql`SELECT DISTINCT 'attempt' AS kind,work_id AS workId FROM exclusive_target
      WHERE p='work' AND resource_kind IN (${kinds})
        AND ${startsWith("resource_id", `${canonicalJson(parts).slice(0, -1)},`)}`;
  /** An assignment stored before the source instance joined its key begins with
   * the workspace. */
  const earlier = sql`${targets(sql`'tracker-assignment'`, id)}
    AND json_array_length(resource_id)=2`;
  // Branches and assignments both begin with the source instance and this ID.
  const held = targets(
    sql`'branch','tracker-assignment'`,
    instanceOf(subject),
    id,
  );
  // Only a repository has branches and pull requests.
  if (subject.kind === "tracker")
    return db.all(sql`${earlier} UNION ${held} ORDER BY workId`);
  return db.all<OpenSourceWork>(
    sql`${earlier}
      UNION ${held}
      UNION SELECT 'merge',pull_id FROM merge_wish
        WHERE p='work' AND ${startsWith("pull_id", `pull:${subject.forgeId}:${id}:`)}
          AND ${inFlight(nowMs, epoch)}
      ORDER BY kind,workId`,
  );
}

/** Whether somebody may still claim an offer of the source. */
function hasOpenOffer(
  db: Queries,
  subject: SourceSubject,
  nowMs: number,
): boolean {
  // A target names its source instance first and its repository or workspace
  // second. An assignment stored before that names its workspace first.
  const id = sql`json_extract(target.value,'$.id')`;
  return !!first(
    db,
    sql`SELECT 1 FROM offer, json_each(offer.payload,'$.targets') AS target
      WHERE offer.p='work' AND offer.status='pending' AND offer.expires_ms>${nowMs}
        AND CASE json_array_length(${id})
          WHEN 2 THEN json_extract(${id},'$[0]')=${idOf(subject)}
          ELSE json_extract(${id},'$[0]')=${instanceOf(subject)}
            AND json_extract(${id},'$[1]')=${idOf(subject)} END
      LIMIT 1`,
  );
}

/** Whether a registry's answer is one of the versions kept here. */
const isKept = (db: Queries, binding: VerifiedBinding): boolean =>
  historiesOf(db, ownerOf(binding.subject)).some(
    ({ subject, records }) =>
      subjectKey(subject) === subjectKey(binding.subject) &&
      records.some(
        (record) =>
          binding.record !== undefined &&
          serializeModeRecord(record) === serializeModeRecord(binding.record),
      ),
  );

/** The versions a registry has after the ones kept here. None when the store is
 * ahead: the registry never bound the source to anyone since. Undefined when
 * the two hold different histories. */
const laterThan = (
  kept: SourceHistory["records"],
  records: SourceHistory["records"],
) => followOn(kept, records) ?? (followOn(records, kept) ? [] : undefined);

interface KeptOwner {
  readonly record: StoredOwner;
  readonly occurredAtMs: number;
}

/** When the operator last spoke for the owner. */
const wordOf = ({ record, occurredAtMs }: KeptOwner): number =>
  record.otherHubs?.sinceMs ?? occurredAtMs;

/** When the operator last spoke for the source: for its owner, or by binding it.
 * A word for the owner does not count for a project that it left stopped. */
const confirmedAt = (
  owner: KeptOwner,
  subject: SourceSubject,
  binding: ModeRecord,
): number =>
  Math.max(
    owner.record.otherHubs?.ownSinceMs?.[subjectKey(subject)] ?? wordOf(owner),
    binding.updatedAtMs,
  );

/** The project's binding and its owner, where this store answers for them. */
function boundHere(db: Queries, subject: SourceSubject) {
  const owner = readOwner(db, ownerOf(subject));
  const binding = readBinding(db, subject);
  return owner && !owner.record.inRegistry && binding && isBound(binding)
    ? { owner, binding }
    : undefined;
}

/** What the owner's record says once this evidence has stopped the project.
 * Undefined for evidence that changes nothing. */
function stoppedBy(
  { record, occurredAtMs }: KeptOwner,
  key: string,
  found: FoundEvidence,
  confirmedAtMs: number,
): Pick<StoredOwner, "otherHubs" | "settled"> | undefined {
  const { settled, otherHubs } = record;
  const {
    sinceMs = occurredAtMs,
    seen,
    evidence,
    unlisted,
    ownSinceMs,
  } = otherHubs ?? {};
  const kept = evidence?.[key];
  const all = withEvidence(kept, found);
  // The mark alone is news, once: it does not say how much more there was.
  const isBeyond = !!kept && all === kept && !isListed(kept, found);
  if (
    (all === kept && (!isBeyond || unlisted?.[key])) ||
    !isNews(found, confirmedAtMs, settled?.[key])
  )
    return undefined;
  return {
    ...(settled ? { settled } : {}),
    otherHubs: {
      sinceMs,
      ...(ownSinceMs ? { ownSinceMs } : {}),
      seen: { [key]: found.reason, ...seen },
      evidence: { ...evidence, [key]: all },
      ...(unlisted || isBeyond
        ? { unlisted: { ...unlisted, ...(isBeyond && { [key]: true }) } }
        : {}),
    },
  };
}

/** Whether the configuration has this Jira project. */
const isProjectOf =
  (projects: readonly string[]) =>
  (subject: SourceSubject): boolean =>
    projects.includes(subjectId(subject));

/** Whether an attempt at this Jira issue may launch nothing, because its project
 * is stopped or its site waits for the operator. Work of any other source, and of
 * one that a registry answers for, is not judged. */
export const jiraLaunchStopped =
  (epoch: number) =>
  (db: Queries, workId: string): boolean => {
    const subject = jiraIssueOf(workId)?.subject;
    const owner = subject && readOwner(db, ownerOf(subject))?.record;
    return !!owner && !owner.inRegistry && !answersFor(owner, subject, epoch);
  };

/** What anyone may ask of the store, also of a backup that is not open yet. */
export function sourceBindingReads(
  read: Queries,
  jiraProjects: readonly string[] = [],
) {
  return {
    /** Whether nothing new of the Jira project of this work may start. */
    jiraProjectStopped: (workId: string, epoch: number): boolean =>
      readQuery(() => {
        const issue = jiraIssueOf(workId);
        return (
          !!issue &&
          !answersFor(
            readOwner(read, ownerOf(issue.subject))?.record,
            issue.subject,
            epoch,
          )
        );
      }),
    /** What a dispatcher that claims a Jira issue has to know to judge the
     * markers it found there. */
    jiraClaimFacts: (input: JiraReporter, leaseIds: readonly string[]) =>
      readQuery(() => {
        const issue = reportedIssue(read, input, isProjectOf(jiraProjects));
        if (!issue.ok) return issue;
        const { subject } = issue;
        const bound = boundHere(read, subject);
        if (!bound) return refuse("not-found");
        const { owner, binding } = bound;
        const settled = owner.record.settled?.[subjectKey(subject)] ?? [];
        return {
          ok: true,
          value: {
            confirmedAtMs: newsFrom(confirmedAt(owner, subject, binding)),
            settled: settled.map(({ reason, id, atMs }) => ({
              reason,
              id,
              atMs,
            })),
            knownLeaseIds: leasesGivenOut(read, leaseIds),
          },
        } as const;
      }),
    /** Undefined for a source whose owner has no binding here. */
    storedSource: (
      subject: SourceSubject,
      epoch: number,
    ): StoredSource | undefined =>
      readQuery(() => {
        const owner = readOwner(read, ownerOf(subject));
        const otherHub = otherHubAt(owner?.record, subject);
        const stop = stopOf(owner?.record.otherHubs, subjectKey(subject));
        const record = readBinding(read, subject);
        const giveBack = currentGiveBack(read, subject, record);
        return (
          owner && {
            confirmed: inEpoch(owner.record, epoch),
            record,
            ...(giveBack
              ? { giveBack: giveBack.state, handoff: giveBack.handoff }
              : {}),
            ...(owner.record.inRegistry ? { inRegistry: true } : {}),
            ...(otherHub ? { otherHub } : {}),
            ...stop,
          }
        );
      }),
    /** Every version of each source that the subject's owner has here. */
    storedHistories: (subject: SourceSubject): readonly SourceHistory[] =>
      readQuery(() => historiesOf(read, ownerOf(subject))),
    /** The work that a give-back of the source waits for. */
    openSourceWork: (
      subject: SourceSubject,
      nowMs: number,
      epoch: number,
    ): readonly OpenSourceWork[] =>
      readQuery(() => startedWork(read, subject, nowMs, epoch)),
  };
}

function sourceBindingOperations(
  mutate: RecoveryMutation,
  epoch: number,
  now: () => number,
  jiraProjects: readonly string[] = [],
) {
  const configuredKeys = new Set(
    jiraProjects.map((project) => {
      const [trackerInstanceId = "", trackerNamespace = ""] = parseStoredJson(
        project,
      ) as string[];
      return subjectKey({
        kind: "tracker",
        trackerInstanceId,
        trackerNamespace,
      });
    }),
  );
  function keepOwner(
    db: Queries,
    subject: SourceSubject,
    actor: string,
    nowMs: number,
    more: Omit<
      StoredOwner,
      "version" | "owner" | "recoveryEpoch" | "actor"
    > = {},
    confirmedIn = epoch,
  ) {
    const owner = ownerOf(subject);
    const revision = (readOwner(db, owner)?.revision ?? 0) + 1;
    insertEvent(db, OWNER, owner, revision, owner, nowMs, {
      version: 1,
      owner,
      recoveryEpoch: confirmedIn,
      actor,
      ...more,
    } satisfies StoredOwner);
  }

  /** Append one version of a source's record. */
  function keepRecord(
    db: Queries,
    { subject, actor }: Pick<SourceBindingChange, "subject" | "actor">,
    record: ModeRecord,
  ) {
    const entity = subjectKey(subject);
    insertEvent(
      db,
      BINDING,
      entity,
      (latestEvent<StoredBinding>(db, BINDING, entity)?.revision ?? 0) + 1,
      ownerOf(subject),
      record.updatedAtMs,
      { version: 1, subject, record, actor } satisfies StoredBinding,
    );
  }

  function keepBinding(
    db: Queries,
    change: SourceBindingChange,
    nowMs: number,
    fieldsAt: (atMs: number) => Parameters<typeof nextRecord>[2],
  ) {
    const latest = readBinding(db, change.subject) ?? null;
    // The clock may have gone back since the last version, which stays first.
    const atMs = Math.max(nowMs, latest?.updatedAtMs ?? 0);
    const record = nextRecord(
      {
        latest,
        recordDigest: latest && recordDigest(latest),
      },
      atMs,
      fieldsAt(atMs),
    );
    keepRecord(db, change, record);
  }

  /** Whether any source of these is still at work. */
  const anyOpen = (
    db: Queries,
    histories: readonly SourceHistory[],
    nowMs: number,
  ) =>
    histories.some(
      ({ subject }) =>
        hasOpenOffer(db, subject, nowMs) ||
        startedWork(db, subject, nowMs, epoch).length > 0,
    );

  return {
    /** Bind a source here. The owner's first one records the owner with it. */
    bindSource(input: SourceBindingChange): Promise<Decision> {
      const { subject, instanceId, actor, trackerBinding, addsRepository } =
        input;
      return mutate("directory", [], (db) => {
        const owner = readOwner(db, ownerOf(subject));
        if (owner && !answersFor(owner.record, subject, epoch))
          return refuse("person-required");
        const latest = readBinding(db, subject);
        const bound = isBound(latest) ? latest?.trackerBinding : undefined;
        if (isBound(latest)) {
          const isKnown = trackerBinding
            ? confirmsRepository(bound, trackerBinding.targetRepository)
            : bound === undefined;
          if (isKnown) return unchanged;
          // Work of the repository it was bound for may still be open.
          if (
            !addsRepository ||
            !bound ||
            confirmedRepositories(bound).length >= MAX_CONFIRMED_REPOSITORIES
          )
            return refuse("stale-revision");
        }
        const kept =
          bound && trackerBinding
            ? withRepository(bound, trackerBinding.targetRepository)
            : trackerBinding;
        const { nowMs } = decidedNow({ nowMs: 0 }, now);
        if (!owner) keepOwner(db, subject, actor, nowMs);
        keepBinding(db, input, nowMs, () => ({
          mode: "managed",
          pinnedInstanceId: instanceId,
          ...(kept ? { trackerBinding: kept } : {}),
        }));
        return changed;
      });
    },
    /** End a binding, once nothing of the source is open. With a `handoff`,
     * only while that give-back is in force. */
    removeSource(
      input: SourceBindingChange & { readonly handoff?: number },
    ): Promise<Decision> {
      const { subject, actor, handoff } = input;
      return mutate("directory", ["work"], (db) => {
        if (readOwner(db, ownerOf(subject))?.record.inRegistry)
          return refuse("person-required");
        const record = readBinding(db, subject);
        const giveBack = currentGiveBack(db, subject, record);
        if (handoff !== undefined && giveBack?.handoff !== handoff)
          return refuse("stale-revision");
        if (!isBound(record)) return refuse("not-found");
        const { nowMs } = decidedNow({ nowMs: 0 }, now);
        // Nobody can claim an offer of a source that is being given back.
        if (
          (!giveBack && hasOpenOffer(db, subject, nowMs)) ||
          startedWork(db, subject, nowMs, epoch).length
        )
          return refuse("exclusive-target-conflict");
        keepBinding(db, input, nowMs, (drainedAtMs) => ({
          mode: "unmanaged",
          pinnedInstanceId: null,
          drainedRemoval: { authorizedBy: actor, drainedAtMs },
        }));
        return changed;
      });
    },
    /** Begin or call off giving a bound source back. From its start on nothing
     * new of the source is offered, claimed or merged, and what runs goes on. */
    markGiveBack(
      { subject, actor }: Pick<SourceBindingChange, "subject" | "actor">,
      inForce: boolean,
    ): Promise<Decision> {
      return mutate("directory", [], (db) => {
        const owner = ownerOf(subject);
        if (readOwner(db, owner)?.record.inRegistry)
          return refuse("person-required");
        const record = readBinding(db, subject);
        if (!record || !isBound(record)) return refuse("not-found");
        if ((currentGiveBack(db, subject, record) !== undefined) === inForce)
          return unchanged;
        const { nowMs } = decidedNow({ nowMs: 0 }, now);
        const { authorityGeneration } = record;
        keepGiveBack(db, owner, nowMs, {
          subject,
          authorityGeneration,
          inForce,
          actor,
        });
        return changed;
      });
    },
    /** A pull request that another Hub opened stops the source, when it is from
     * after the binding and after the operator last spoke for the owner. Who may
     * edit a pull request can write such a mark, so it can stop a source and
     * never start one. */
    noteOtherHub({
      subject,
      instanceId,
      openedAtMs,
    }: {
      readonly subject: SourceSubject;
      readonly instanceId: string;
      readonly openedAtMs: number;
    }): Promise<Decision> {
      return mutate("directory", [], (db) => {
        const owner = readOwner(db, ownerOf(subject));
        const binding = readBinding(db, subject);
        if (!owner || !binding || !isBound(binding)) return unchanged;
        if (!answersFor(owner.record, subject, epoch)) return unchanged;
        const { sinceMs = owner.occurredAtMs, seen = {} } =
          owner.record.otherHubs ?? {};
        if (openedAtMs <= confirmedAt(owner, subject, binding))
          return unchanged;
        const { nowMs } = decidedNow({ nowMs: 0 }, now);
        keepOwner(db, subject, owner.record.actor, nowMs, {
          otherHubs: {
            sinceMs,
            seen: { ...seen, [subjectKey(subject)]: instanceId },
          },
        });
        return changed;
      });
    },
    /** What a dispatcher found while it claimed an issue stops the project of
     * that issue, and no other, when it is news since the operator last spoke
     * for it. While the project is stopped, more of it is kept, so that one
     * confirmation covers all. It can stop a project and never start one. */
    noteJiraEvidence(
      input: JiraReporter & { readonly evidence: JiraEvidence },
    ): Promise<Decision | typeof grantStale> {
      return mutate("directory", ["work"], (db) => {
        const { nowMs } = decidedNow(input, now);
        const issue = reportedIssue(
          db,
          { ...input, nowMs },
          isProjectOf(jiraProjects),
        );
        if (!issue.ok) return issue;
        const { subject, itemId } = issue;
        const bound = boundHere(db, subject);
        if (!bound) return refuse("not-found");
        const { owner, binding } = bound;
        const { reason, id, atMs } = input.evidence;
        const more = stoppedBy(
          owner,
          subjectKey(subject),
          { reason, id, atMs, itemId },
          confirmedAt(owner, subject, binding),
        );
        if (!more) return unchanged;
        // After a restore the owner stays unconfirmed, and the operator reads
        // this evidence too.
        const { actor, recoveryEpoch } = owner.record;
        keepOwner(db, subject, actor, nowMs, more, recoveryEpoch);
        return changed;
      });
    },
    /** The operator says that no other Hub works for the source's owner. The
     * time of each such word counts, because pull requests from before it do
     * not. Of the Jira projects it covers those that are configured, because the
     * operator was shown no other. `settles` is told what evidence the word covers
     * of each source, also of what came in while the operator gave it. */
    confirmSourceOwner(
      subject: SourceSubject,
      actor: string,
      settles?: (evidenceOf: EvidenceOf) => void,
    ): Promise<Decision> {
      return mutate("directory", [], (db) => {
        const owner = readOwner(db, ownerOf(subject));
        if (!owner) return refuse("not-found");
        if (owner.record.inRegistry) return refuse("person-required");
        const { nowMs } = decidedNow({ nowMs: 0 }, now);
        const { otherHubs } = owner.record;
        const left = afterWord(owner.record, nowMs, wordOf(owner), (key) =>
          configuredKeys.has(key),
        );
        keepOwner(db, subject, actor, nowMs, left);
        settles?.((source) => {
          const key = subjectKey(source);
          return stopOf(left.otherHubs, key)
            ? undefined
            : stopOf(otherHubs, key);
        });
        return changed;
      });
    },
    /** From here on a registry answers for every source of the subject's owner,
     * and this store for none. It comes before the versions are written there,
     * so no moment has two answers. */
    moveToRegistry(subject: SourceSubject, actor: string): Promise<Decision> {
      return mutate("directory", ["work"], (db) => {
        const owner = readOwner(db, ownerOf(subject));
        if (!owner) return refuse("not-found");
        if (owner.record.inRegistry) return unchanged;
        if (!inEpoch(owner.record, epoch) || owner.record.otherHubs)
          return refuse("person-required");
        const { nowMs } = decidedNow({ nowMs: 0 }, now);
        const histories = historiesOf(db, ownerOf(subject));
        // The registry knows nothing of a give-back, so it has to end first.
        const isGivingBack = histories.some(
          (history) =>
            currentGiveBack(
              db,
              history.subject,
              readBinding(db, history.subject),
            )?.state === "giving-back",
        );
        if (isGivingBack || anyOpen(db, histories, nowMs))
          return refuse("exclusive-target-conflict");
        keepOwner(db, subject, actor, nowMs, { inRegistry: true });
        return changed;
      });
    },
    /** What the named registry says of a source. Once it says something that is
     * not known here, it has decided for itself, and this store does not answer
     * for the owner again when the configuration stops naming it. */
    noteRegistry(binding: VerifiedBinding): Promise<Decision> {
      const { subject } = binding;
      return mutate("directory", [], (db) => {
        const owner = readOwner(db, ownerOf(subject))?.record;
        if (
          !owner ||
          owner.inRegistry ||
          binding.authorityGeneration === 0 ||
          isKept(db, binding)
        )
          return unchanged;
        const { nowMs } = decidedNow({ nowMs: 0 }, now);
        keepOwner(db, subject, owner.actor, nowMs, { inRegistry: true });
        return changed;
      });
    },
    /** This store answers for the owner of these sources again, with every
     * version that its registry holds. */
    moveFromRegistry(
      histories: readonly SourceHistory[],
      actor: string,
    ): Promise<Decision> {
      return mutate("directory", ["work"], (db) => {
        const [first] = histories;
        if (!first) return refuse("not-found");
        const kept = new Map(
          historiesOf(db, ownerOf(first.subject)).map((history) => [
            subjectKey(history.subject),
            history.records,
          ]),
        );
        const { nowMs } = decidedNow({ nowMs: 0 }, now);
        if (anyOpen(db, histories, nowMs))
          return refuse("exclusive-target-conflict");
        for (const { subject, records } of histories) {
          const later = laterThan(kept.get(subjectKey(subject)) ?? [], records);
          if (!later) return refuse("stale-revision");
          for (const record of later)
            keepRecord(db, { subject, actor }, record);
        }
        keepOwner(db, first.subject, actor, nowMs);
        return changed;
      });
    },
  };
}

/** The bindings as an open Hub reads and changes them. */
export const sourceBindings = (
  read: Queries,
  { mutate }: { readonly mutate: RecoveryMutation },
  { recoveryEpoch }: { readonly recoveryEpoch: number },
  now: () => number,
  { jiraProjects }: Pick<ListenerStorageConfig, "jiraProjects">,
) =>
  Object.assign(
    sourceBindingReads(read, jiraProjects),
    sourceBindingOperations(mutate, recoveryEpoch, now, jiraProjects),
  );
