import { attempt, ok } from "../../shared/outcome.ts";
import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
} from "../../shared/vendor/drizzle.mjs";
import {
  readCheckpoint,
  readLineReport,
  writeReport,
} from "../core/host-operations.ts";
import {
  asObject,
  LATEST_LINE_KEY,
  LINE_PART_KIND,
  LINE_PART_LIMIT,
  LINE_PART_UNITS,
} from "../core/host-wire.ts";
import { sha256 } from "../core/sha256.ts";
import { type HubDatabase, implement } from "./prepared.ts";
import { hubReportCheckpoints, hubReports } from "./schema.ts";

function checkpointQuery(
  db: HubDatabase,
  partition: string,
  incarnation: string,
) {
  return db
    .select({
      acknowledgement: hubReportCheckpoints.acknowledgement,
      retiredAt: hubReportCheckpoints.retiredAt,
    })
    .from(hubReportCheckpoints)
    .where(
      and(
        eq(hubReportCheckpoints.partition, partition),
        eq(hubReportCheckpoints.incarnation, incarnation),
      ),
    )
    .prepare();
}

type LineRow = Pick<
  typeof hubReports.$inferSelect,
  "kind" | "key" | "revision" | "generation" | "body"
>;

function lineBody(text: string | null | undefined) {
  if (text == null) return null;
  const parsed = attempt(
    "invalid-line",
    "could not read the reported line",
    (): unknown => JSON.parse(text),
  );
  return parsed.ok ? asObject(parsed.value) : null;
}

function arrayOf(value: unknown, matches: (entry: unknown) => boolean) {
  return Array.isArray(value) && value.every(matches);
}

const string = (value: unknown) => typeof value === "string";
const object = (value: unknown) => asObject(value) !== null;

function isNeed(value: unknown) {
  const need = asObject(value);
  return (
    need !== null &&
    string(need.cause) &&
    string(need.stage) &&
    string(need.repo) &&
    string(need.target) &&
    string(need.since) &&
    string(need.reason) &&
    arrayOf(need.decisions, object) &&
    arrayOf(need.workspaces, string)
  );
}

function lineSnapshot(text: string) {
  const line = lineBody(text);
  const repo = asObject(line?.repo);
  if (
    line === null ||
    !string(line.runId) ||
    !arrayOf(line.needs, isNeed) ||
    repo === null ||
    !(string(repo.slug) || (repo.slug === null && string(repo.lastSlug))) ||
    !string(repo.path) ||
    !arrayOf(repo.stages, string) ||
    !arrayOf(repo.failedReads, object) ||
    !arrayOf(repo.notes, string)
  )
    return null;
  return line;
}

function assembleParts(manifest: LineRow, rows: readonly LineRow[]) {
  const body = lineBody(manifest.body);
  const count = body?.count;
  const digest = body?.digest;
  const { generation, revision } = manifest;
  if (
    generation < 1 ||
    count !== revision - generation ||
    count < 1 ||
    count > LINE_PART_LIMIT ||
    typeof digest !== "string" ||
    !/^[a-f0-9]{64}$/.test(digest)
  )
    return null;
  const chunks = new Map(
    rows
      .filter(
        (row) => row.kind === LINE_PART_KIND && row.generation === generation,
      )
      .map((row) => [row.key, row]),
  );
  const parts: string[] = [];
  for (let index = 0; index < count; index++) {
    const row = chunks.get(`${generation}:${index}`);
    const piece = lineBody(row?.body)?.chunk;
    if (
      row?.revision !== generation + index ||
      typeof piece !== "string" ||
      piece.length > LINE_PART_UNITS
    )
      return null;
    parts.push(piece);
  }
  const joined = parts.join("");
  if (sha256(joined) !== digest) return null;
  return lineSnapshot(joined);
}

function assembleLine(rows: readonly LineRow[]) {
  const ordinary = rows.find(
    ({ kind, key }) => kind === "line" && key === LATEST_LINE_KEY,
  );
  const manifest = rows.find(
    ({ kind, key }) => kind === LINE_PART_KIND && key === LATEST_LINE_KEY,
  );
  if (!manifest || (ordinary && ordinary.revision >= manifest.revision)) {
    if (ordinary?.body == null) return null;
    return lineSnapshot(ordinary.body);
  }
  return assembleParts(manifest, rows);
}

function lineRows(db: HubDatabase) {
  return db
    .select({
      kind: hubReports.kind,
      key: hubReports.key,
      revision: hubReports.revision,
      generation: hubReports.generation,
      body: hubReports.body,
    })
    .from(hubReports);
}

export function reportOperations() {
  return [
    implement(readCheckpoint, (db, partition, { incarnation }) => {
      const read = checkpointQuery(db, partition, incarnation);
      return ok({
        statements: [read],
        run: () => read.get()?.acknowledgement ?? null,
      });
    }),
    implement(readLineReport, (db, partition, { incarnation, repository }) => {
      const read = lineRows(db)
        .where(
          and(
            eq(hubReports.partition, partition),
            eq(hubReports.incarnation, incarnation),
            eq(hubReports.repository, repository),
            inArray(hubReports.kind, ["line", LINE_PART_KIND]),
            isNotNull(hubReports.body),
          ),
        )
        .prepare();
      return ok({ statements: [read], run: () => assembleLine(read.all()) });
    }),
    implement(writeReport, (db, partition, { incarnation, records, now }) => {
      const stored = records.map(
        ({ repository, kind, key, revision, generation, body }) => ({
          partition,
          incarnation,
          repository,
          kind,
          key,
          revision,
          generation,
          body: JSON.stringify(body),
          reportedAt: now,
        }),
      );
      const byTuple = new Map(
        stored.map((row) => [
          JSON.stringify([row.repository, row.kind, row.key]),
          row.revision,
        ]),
      );
      const acknowledgement = records.at(-1)?.revision ?? 0;
      const seen = checkpointQuery(db, partition, incarnation);
      const retire = db
        .update(hubReportCheckpoints)
        .set({ retiredAt: now })
        .where(
          and(
            eq(hubReportCheckpoints.partition, partition),
            isNull(hubReportCheckpoints.retiredAt),
            sql`${hubReportCheckpoints.incarnation} <> ${incarnation}`,
          ),
        )
        .prepare();
      const old = db
        .select({
          repository: hubReports.repository,
          kind: hubReports.kind,
          key: hubReports.key,
          revision: hubReports.revision,
        })
        .from(hubReports)
        .where(
          and(
            eq(hubReports.partition, partition),
            eq(hubReports.incarnation, incarnation),
            or(
              ...stored.map(({ repository, kind, key }) =>
                and(
                  eq(hubReports.repository, repository),
                  eq(hubReports.kind, kind),
                  eq(hubReports.key, key),
                ),
              ),
            ),
          ),
        )
        .prepare();
      // Receipts and line parts are replay-protected by the incarnation's
      // checkpoint, so expired receipts and superseded parts can be deleted.
      // Older senders can have a larger generation in their outbox. Consume
      // its revisions without publishing a head or blocking subsequent pages.
      const writable = stored.filter(
        ({ kind, key, revision, generation }) =>
          kind !== LINE_PART_KIND ||
          revision - generation <=
            (key === LATEST_LINE_KEY ? LINE_PART_LIMIT : LINE_PART_LIMIT - 1),
      );
      const insert = db.insert(hubReports);
      const checkpointed = (kind: string) =>
        kind === "receipt" || kind === LINE_PART_KIND;
      const rows = stored.some(({ kind }) => checkpointed(kind))
        ? insert.select(sql`
            SELECT ${partition}, ${incarnation}, value ->> '$.repository',
              value ->> '$.kind', value ->> '$.key', value ->> '$.generation',
              value ->> '$.revision', value ->> '$.body', ${now}
            FROM json_each(${JSON.stringify(writable)})
            WHERE value ->> '$.kind' NOT IN ('receipt', ${LINE_PART_KIND}) OR value ->> '$.revision' >
              coalesce((SELECT ${hubReportCheckpoints.acknowledgement}
                FROM ${hubReportCheckpoints}
                WHERE ${hubReportCheckpoints.partition} = ${partition}
                  AND ${hubReportCheckpoints.incarnation} = ${incarnation}), 0)
          `)
        : insert.values(writable);
      const write = rows
        .onConflictDoUpdate({
          target: [
            hubReports.partition,
            hubReports.incarnation,
            hubReports.repository,
            hubReports.kind,
            hubReports.key,
          ],
          set: {
            revision: sql`excluded.revision`,
            generation: sql`excluded.generation`,
            body: sql`excluded.body`,
            reportedAt: sql`excluded.reported_at`,
          },
          setWhere: sql`${hubReports.revision} < excluded.revision`,
        })
        .prepare();
      const lineHeads = writable.filter(
        ({ kind, key }) =>
          (kind === "line" || kind === LINE_PART_KIND) &&
          key === LATEST_LINE_KEY,
      );
      const prune = lineHeads.map((head) =>
        db
          .delete(hubReports)
          .where(
            and(
              eq(hubReports.partition, partition),
              eq(hubReports.incarnation, incarnation),
              eq(hubReports.repository, head.repository),
              eq(hubReports.kind, LINE_PART_KIND),
              sql`${hubReports.revision} < ${head.kind === "line" ? head.revision : head.generation}`,
            ),
          )
          .prepare(),
      );
      const manifests = lineHeads
        .filter(({ kind }) => kind === LINE_PART_KIND)
        .map((head) => {
          const earlier = lineRows(db)
            .where(
              and(
                eq(hubReports.partition, partition),
                eq(hubReports.incarnation, incarnation),
                eq(hubReports.repository, head.repository),
                eq(hubReports.kind, LINE_PART_KIND),
                eq(hubReports.generation, head.generation),
                isNotNull(hubReports.body),
              ),
            )
            .prepare();
          const clearOrdinary = db
            .update(hubReports)
            .set({ body: null })
            .where(
              and(
                eq(hubReports.partition, partition),
                eq(hubReports.incarnation, incarnation),
                eq(hubReports.repository, head.repository),
                eq(hubReports.kind, "line"),
                eq(hubReports.key, LATEST_LINE_KEY),
                sql`${hubReports.revision} < ${head.revision}`,
              ),
            )
            .prepare();
          return { head, earlier, clearOrdinary };
        });
      const checkpoint = db
        .insert(hubReportCheckpoints)
        .values({ partition, incarnation, acknowledgement })
        .onConflictDoUpdate({
          target: [
            hubReportCheckpoints.partition,
            hubReportCheckpoints.incarnation,
          ],
          set: { acknowledgement },
          setWhere: sql`${hubReportCheckpoints.acknowledgement} < excluded.acknowledgement`,
        })
        .prepare();
      return ok({
        statements: [
          seen,
          old,
          retire,
          write,
          ...prune,
          ...manifests.flatMap(({ earlier, clearOrdinary }) => [
            earlier,
            clearOrdinary,
          ]),
          checkpoint,
        ],
        run: () => {
          const prior = seen.get();
          if (prior?.retiredAt != null) return { stale: true } as const;
          if (
            old
              .all()
              .some(
                ({ repository, kind, key, revision }) =>
                  revision >
                  (byTuple.get(JSON.stringify([repository, kind, key])) ?? 0),
              )
          ) {
            return { stale: true } as const;
          }
          const after = prior?.acknowledgement ?? 0;
          const fresh = manifests.filter(({ head }) => head.revision > after);
          // Check a manifest against earlier pages and this page before it
          // can replace the prior line, including on an incomplete retry.
          for (const { head, earlier } of fresh) {
            const incoming = stored.filter(
              (row) =>
                row.repository === head.repository && row.revision > after,
            );
            if (!assembleParts(head, [...earlier.all(), ...incoming]))
              return { stale: true, reason: "incomplete-line" } as const;
          }
          // A page may mix an already accepted revision with fresh rows.
          // The upsert leaves each equal row untouched, including an expired body.
          if (!prior) retire.run();
          write.run();
          for (const [index, head] of lineHeads.entries())
            if (head.revision > after) prune[index]?.run();
          // Preserve the revision of the old line while removing its body so
          // it cannot reappear when an older part of the newer line expires.
          for (const { clearOrdinary } of fresh) clearOrdinary.run();
          checkpoint.run();
          return { stale: false, acknowledgement } as const;
        },
      });
    }),
  ];
}
