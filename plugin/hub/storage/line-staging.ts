/**
 * The staging quota of split lines: what the hub holds of a line's parts
 * whose generation is not the published one, how a page's new parts are
 * admitted under it, and how an expired or refused generation is reclaimed.
 */
import { and, eq, isNotNull, lt, sql } from "../../shared/vendor/drizzle.mjs";
import {
  LATEST_LINE_KEY,
  LINE_PART_KIND,
  LINE_STAGED_BYTES,
  LINE_STAGED_MS,
  LINE_STAGED_PARTS,
  type RefusedGeneration,
  type LineRefusalReason,
} from "../core/host-wire.ts";
import type { HubDatabase } from "./prepared.ts";
import { hubReports } from "./schema.ts";

/** A report row as `writeReport` stores it, its body serialized. */
export interface StagedRow {
  readonly repository: string;
  readonly kind: string;
  readonly key: string;
  readonly revision: number;
  readonly generation: number;
  readonly body: string;
}

/** What one line may stage. */
const STAGING_LIMITS = { parts: LINE_STAGED_PARTS, bytes: LINE_STAGED_BYTES };

const encoder = new TextEncoder();
const generationKey = (repository: string, generation: number) =>
  JSON.stringify([repository, generation]);

/** The refusals of one page, by line generation. */
export class LineRefusals {
  readonly #byGeneration = new Map<string, RefusedGeneration>();

  refuse(repository: string, generation: number, reason: LineRefusalReason) {
    const key = generationKey(repository, generation);
    if (!this.#byGeneration.has(key))
      this.#byGeneration.set(key, { repository, generation, reason });
  }

  /** Whether `row` is a part or manifest of a refused generation. */
  covers(row: Pick<StagedRow, "repository" | "kind" | "generation">) {
    return (
      row.kind === LINE_PART_KIND &&
      this.#byGeneration.has(generationKey(row.repository, row.generation))
    );
  }

  list(): RefusedGeneration[] {
    return [...this.#byGeneration.values()];
  }
}

/**
 * The statements that hold one page's new parts to their line's staging
 * quota: per repository with parts on the page, a reclaim of its expired
 * staged parts and a read of what it still stages; per generation on the
 * page, a discard of its staged parts for when it is refused, which never
 * reaches the published generation's parts.
 */
export function lineStaging(
  db: HubDatabase,
  partition: string,
  incarnation: string,
  stored: readonly StagedRow[],
  now: number,
  limits = STAGING_LIMITS,
) {
  const parts = stored.filter(({ kind }) => kind === LINE_PART_KIND);
  const line = (repository: string) =>
    and(
      eq(hubReports.partition, partition),
      eq(hubReports.incarnation, incarnation),
      eq(hubReports.repository, repository),
      eq(hubReports.kind, LINE_PART_KIND),
    );
  // Parts outside the published manifest's generation, the line's staging.
  const staged = (repository: string) =>
    and(
      line(repository),
      sql`${hubReports.key} <> ${LATEST_LINE_KEY}`,
      sql`${hubReports.generation} <> coalesce((SELECT ${hubReports.generation}
        FROM ${hubReports} WHERE ${line(repository)}
          AND ${hubReports.key} = ${LATEST_LINE_KEY}), -1)`,
    );
  const lines = [...new Set(parts.map(({ repository }) => repository))].map(
    (repository) => ({
      repository,
      pieces: parts.filter(
        (row) => row.repository === repository && row.key !== LATEST_LINE_KEY,
      ),
      reclaim: db
        .delete(hubReports)
        .where(
          and(
            staged(repository),
            lt(hubReports.reportedAt, now - LINE_STAGED_MS),
          ),
        )
        .prepare(),
      usage: db
        .select({
          generation: hubReports.generation,
          parts: sql<number>`count(*)`,
          bytes: sql<number>`coalesce(sum(length(CAST(${hubReports.body} AS BLOB))), 0)`,
        })
        .from(hubReports)
        .where(and(staged(repository), isNotNull(hubReports.body)))
        .groupBy(hubReports.generation)
        .prepare(),
    }),
  );
  const discards = new Map(
    parts.map(({ repository, generation }) => [
      generationKey(repository, generation),
      db
        .delete(hubReports)
        .where(and(staged(repository), eq(hubReports.generation, generation)))
        .prepare(),
    ]),
  );
  return {
    statements: [
      ...lines.flatMap(({ reclaim, usage }) => [reclaim, usage]),
      ...discards.values(),
    ],
    /**
     * Reclaims each line's expired staged parts, then admits the page's
     * parts above `after` in page order while their line stays within
     * `limits` (`LINE_STAGED_PARTS` and `LINE_STAGED_BYTES`); the
     * generation of a part past either is refused whole, and what it held
     * no longer counts against the parts that follow.
     */
    admit(after: number, refusals: LineRefusals) {
      for (const { repository, pieces, reclaim, usage } of lines) {
        reclaim.run();
        const held = new Map(usage.all().map((row) => [row.generation, row]));
        for (const row of pieces.filter(({ revision }) => revision > after)) {
          if (refusals.covers(row)) continue;
          const size = encoder.encode(row.body).length;
          let parts = 1;
          let bytes = size;
          for (const other of held.values()) {
            parts += other.parts;
            bytes += other.bytes;
          }
          const { generation } = row;
          if (parts > limits.parts || bytes > limits.bytes) {
            refusals.refuse(repository, generation, "line-quota");
            held.delete(generation);
            continue;
          }
          const own = held.get(generation);
          held.set(generation, {
            generation,
            parts: (own?.parts ?? 0) + 1,
            bytes: (own?.bytes ?? 0) + size,
          });
        }
      }
    },
    /** Deletes the staged parts of every refused generation. */
    discard(refusals: LineRefusals) {
      for (const { repository, generation } of refusals.list())
        discards.get(generationKey(repository, generation))?.run();
    },
  };
}

/**
 * The trimming job's reclaim of staged parts: the row ids of the oldest parts
 * of `partition` accepted before `before` whose generation is not their
 * line's published one, at most `limit` of them.
 */
export function expiredStagedParts(
  db: HubDatabase,
  partition: string,
  before: number,
  limit: number,
) {
  return db
    .select({ id: sql<number>`rowid` })
    .from(hubReports)
    .where(
      and(
        eq(hubReports.partition, partition),
        eq(hubReports.kind, LINE_PART_KIND),
        lt(hubReports.reportedAt, before),
        isNotNull(hubReports.body),
        sql`${hubReports.key} <> ${LATEST_LINE_KEY}`,
        sql`NOT EXISTS (SELECT 1 FROM ${hubReports} AS head
          WHERE head.partition = ${hubReports.partition}
            AND head.incarnation = ${hubReports.incarnation}
            AND head.repository = ${hubReports.repository}
            AND head.kind = ${LINE_PART_KIND}
            AND head.key = ${LATEST_LINE_KEY}
            AND head.generation = ${hubReports.generation})`,
      ),
    )
    .orderBy(hubReports.reportedAt)
    .limit(limit);
}
