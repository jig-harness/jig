// Scope: giving a repository back to another dispatcher (OP-ID-11): the mark
// that ends new work of a bound source while what runs may still finish, the
// stops made for it, and what stays open on the forge afterwards. The mark names
// one generation of the binding, so ending or renewing the binding ends it too.
import { sql } from "drizzle-orm/sql";
import type { ModeRecord } from "../core/source-bindings/mode-record.ts";
import {
  type SourceSubject,
  subjectKey,
} from "../core/source-bindings/subjects.ts";
import { changed, type Queries, readQuery, unchanged } from "./connection.ts";
import { insertEvent, latestEvent } from "./enrollment-records.ts";
import { managedNumbers } from "./publication.ts";
import type { RecoveryMutation } from "./recovered.ts";
import {
  canonicalJson,
  repoPartition,
  startsWith,
  trackerPartition,
} from "./records.ts";
import { inboxSubjectId } from "./work-id.ts";

const FAMILY = "source-give-back";

type Repository = Extract<SourceSubject, { kind: "repository" }>;

interface StoredGiveBack {
  readonly version: 1;
  readonly subject: SourceSubject;
  /** The generation of the binding that is given back. */
  readonly authorityGeneration: number;
  /** Whether it still counts: false once the operator took it back early. */
  readonly inForce: boolean;
  readonly actor: string;
}

/** `giving-back` until the binding has ended, then `given-back` until the next
 * one. */
export type GiveBackState = "giving-back" | "given-back";

export interface CurrentGiveBack {
  readonly state: GiveBackState;
  /** The number of this one give-back of the source. No other has it, also not
   * the next one of the same binding. */
  readonly handoff: number;
}

export function currentGiveBack(
  db: Queries,
  subject: SourceSubject,
  record: ModeRecord | undefined,
): CurrentGiveBack | undefined {
  const mark = latestEvent<StoredGiveBack>(db, FAMILY, subjectKey(subject));
  if (!record || !mark?.record.inForce) return undefined;
  const { authorityGeneration } = mark.record;
  const handoff = mark.revision;
  if (record.mode === "managed")
    return record.authorityGeneration === authorityGeneration
      ? { state: "giving-back", handoff }
      : undefined;
  return record.authorityGeneration === authorityGeneration + 1
    ? { state: "given-back", handoff }
    : undefined;
}

export function keepGiveBack(
  db: Queries,
  owner: string,
  occurredAtMs: number,
  mark: Omit<StoredGiveBack, "version">,
) {
  const entity = subjectKey(mark.subject);
  const revision = (latestEvent(db, FAMILY, entity)?.revision ?? 0) + 1;
  insertEvent(db, FAMILY, entity, revision, owner, occurredAtMs, {
    version: 1,
    ...mark,
  } satisfies StoredGiveBack);
}

/** What every stop made for a give-back of this repository starts with. */
const stopPrefix = ({ forgeId, repoId }: Repository) =>
  `give-back:${forgeId}:${repoId}`;

/** The one stop of this work in one give-back, however often it is asked for.
 * The next give-back has its own, because calling one off lifts its stops. */
export const giveBackStopId = (
  subject: Repository,
  handoff: number,
  workId: string,
): string => inboxSubjectId(stopPrefix(subject), `${handoff}:${workId}`);

export interface OpenOnForge {
  readonly number: number;
  /** Null when the Hub has not read it yet. */
  readonly title: string | null;
}

/** The open pull requests the Hub looked after, and the open issues that it
 * worked on or that carry the pickup label, as it last read them. */
export interface LeftOpen {
  readonly pullRequests: readonly OpenOnForge[];
  readonly issues: readonly OpenOnForge[];
}

const isOpen = sql.raw(
  "i.closed_ms IS NULL AND i.source_state IS NOT 'closed' AND i.source_state IS NOT 'merged'",
);

const listed = (
  rows: readonly { readonly number: string; readonly title: string | null }[],
): readonly OpenOnForge[] =>
  rows
    .map(({ number, title }) => ({ number: Number(number), title }))
    .sort((a, b) => a.number - b.number);

function leftOpen(
  db: Queries,
  { forgeId, repoId }: Repository,
  pickupLabel: string | undefined,
): LeftOpen {
  return {
    pullRequests: listed(
      db.all(sql`SELECT m.number,i.title
        FROM (${managedNumbers(forgeId, repoId)}) AS m
        LEFT JOIN source_item AS i ON i.p=${repoPartition(forgeId, repoId)}
          AND i.pr_number=CAST(m.number AS INTEGER)
        WHERE ${isOpen}`),
    ),
    issues: listed(
      db.all(sql`SELECT json_extract(i.item,'$[1]') AS number,i.title
        FROM source_item AS i
        WHERE i.p=${trackerPartition(forgeId)} AND i.source_kind='issue' AND ${isOpen}
          AND ${startsWith("i.item", `${canonicalJson([repoId]).slice(0, -1)},`)}
          AND (EXISTS (SELECT 1 FROM attempt WHERE p='work'
              AND work_id=${`issue:${forgeId}:${repoId}:`} || json_extract(i.item,'$[1]'))
            OR EXISTS (SELECT 1 FROM item_facet AS f WHERE f.p=i.p AND f.item=i.item
              AND f.facet='issue-label' AND f.value_text=${pickupLabel ?? null}))`),
    ),
  };
}

export const giveBackReads = (read: Queries) => ({
  leftOpen: (subject: Repository, pickupLabel?: string): LeftOpen =>
    readQuery(() => leftOpen(read, subject, pickupLabel)),
});

export const giveBackOperations = (mutate: RecoveryMutation) => ({
  /** Lift the stops that giving this repository back made, and no other. */
  releaseGiveBackStops(subject: Repository) {
    const prefix = `${stopPrefix(subject)}:`;
    return mutate("work", [], (db) => {
      const lifted = db.all(sql`UPDATE control_request
        SET disposition='superseded',revision=revision+1
        WHERE p='work' AND disposition IS NULL
          AND ${startsWith("request_id", prefix)} RETURNING request_id`);
      return lifted.length ? changed : unchanged;
    });
  },
});
