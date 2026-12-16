import { attempt, ok } from "../../shared/outcome.ts";
import {
  hasFields,
  isLineNeed,
  isNumber,
  isString,
  listOf,
  NEED_FIELDS,
  nullOr,
} from "../../dispatch/lib/line-fields.ts";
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
import { LineRefusals, lineStaging } from "./line-staging.ts";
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

const strings = (value: unknown) =>
  Array.isArray(value) && value.every(isString);

// A reported line is another machine's, so the hub also requires the
// contract's fields the host's own reader leaves unread.
const isNeedList = (value: unknown) =>
  Array.isArray(value) &&
  value.every(
    (need) =>
      isLineNeed(need) &&
      hasFields(need, {
        ...NEED_FIELDS,
        stage: isString,
        pr: nullOr(isNumber),
        item: nullOr(isString),
        url: nullOr(isString),
        title: nullOr(isString),
        notified: nullOr((value) =>
          hasFields(value, {
            at: nullOr(isString),
            outcome: isString,
            workspace: nullOr(isString),
            detail: (v) => v === undefined || isString(v),
          }),
        ),
        workspaces: strings,
      }),
  );

const isFailedReadList = listOf({
  record: isString,
  source: isString,
  detail: isString,
});

function lineSnapshot(text: string) {
  const line = lineBody(text);
  const repo = asObject(line?.repo);
  if (
    line === null ||
    !isString(line.runId) ||
    !isNeedList(line.needs) ||
    repo === null ||
    !(isString(repo.slug) || (repo.slug === null && isString(repo.lastSlug))) ||
    !isString(repo.path) ||
    !strings(repo.stages) ||
    !isFailedReadList(repo.failedReads) ||
    !strings(repo.notes)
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

export function assembleLine(rows: readonly LineRow[]) {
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
      // The rows are bound when the page is written, without the generations
      // the staging quota or an incomplete manifest refused.
      const filtered = stored.some(({ kind }) => checkpointed(kind));
      const rows = filtered
        ? insert.select(sql`
            SELECT ${partition}, ${incarnation}, value ->> '$.repository',
              value ->> '$.kind', value ->> '$.key', value ->> '$.generation',
              value ->> '$.revision', value ->> '$.body', ${now}
            FROM json_each(${sql.placeholder("rows")})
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
      // A manifest left out above never becomes a head, so no prune reaches
      // the parts its generation staged.
      const oversized = stored
        .filter(
          (row) =>
            row.kind === LINE_PART_KIND &&
            row.key === LATEST_LINE_KEY &&
            !writable.includes(row),
        )
        .map((head) => ({
          head,
          discard: db
            .delete(hubReports)
            .where(
              and(
                eq(hubReports.partition, partition),
                eq(hubReports.incarnation, incarnation),
                eq(hubReports.repository, head.repository),
                eq(hubReports.kind, LINE_PART_KIND),
                eq(hubReports.generation, head.generation),
              ),
            )
            .prepare(),
        }));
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
      const staging = lineStaging(db, partition, incarnation, writable, now);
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
          ...oversized.map(({ discard }) => discard),
          ...staging.statements,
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
          const refusals = new LineRefusals();
          staging.admit(after, refusals);
          const fresh = manifests.filter(
            ({ head }) => head.revision > after && !refusals.covers(head),
          );
          // Check a manifest against earlier pages and this page before it
          // can replace the prior line, including on an incomplete retry. A
          // manifest its parts do not complete is acknowledged and refused
          // with its generation, so the host stages the line again.
          const published = fresh.filter(({ head, earlier }) => {
            const incoming = stored.filter(
              (row) =>
                row.repository === head.repository &&
                row.revision > after &&
                !refusals.covers(row),
            );
            if (assembleParts(head, [...earlier.all(), ...incoming]))
              return true;
            refusals.refuse(
              head.repository,
              head.generation,
              "incomplete-line",
            );
            return false;
          });
          // A page may mix an already accepted revision with fresh rows.
          // The upsert leaves each equal row untouched, including an expired body.
          if (!prior) retire.run();
          if (filtered)
            write.run({
              rows: JSON.stringify(
                writable.filter((row) => !refusals.covers(row)),
              ),
            });
          else write.run();
          for (const [index, head] of lineHeads.entries())
            if (head.revision > after && !refusals.covers(head))
              prune[index]?.run();
          // Preserve the revision of the old line while removing its body so
          // it cannot reappear when an older part of the newer line expires.
          for (const { clearOrdinary } of published) clearOrdinary.run();
          staging.discard(refusals);
          const refused = refusals.list();
          const skipped = oversized
            .filter(({ head }) => head.revision > after)
            .map(({ head, discard }) => {
              discard.run();
              const { repository, generation, revision } = head;
              return { repository, generation, parts: revision - generation };
            });
          checkpoint.run();
          return {
            stale: false,
            acknowledgement,
            ...(refused.length > 0 ? { refused } : {}),
            ...(skipped.length > 0 ? { skipped } : {}),
          } as const;
        },
      });
    }),
  ];
}
