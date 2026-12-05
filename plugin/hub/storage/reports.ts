import { ok } from "../../shared/outcome.ts";
import { and, eq, isNull, or, sql } from "../../shared/vendor/drizzle.mjs";
import { readCheckpoint, writeReport } from "../core/host-operations.ts";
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

export function reportOperations() {
  return [
    implement(readCheckpoint, (db, partition, { incarnation }) => {
      const read = checkpointQuery(db, partition, incarnation);
      return ok({
        statements: [read],
        run: () => read.get()?.acknowledgement ?? null,
      });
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
      // Tick receipts are replay-protected by the incarnation's checkpoint,
      // so their expired tuples can be deleted. Other records keep their
      // per-tuple revision comparisons.
      const insert = db.insert(hubReports);
      const rows = stored.some(({ kind }) => kind === "receipt")
        ? insert.select(sql`
            SELECT ${partition}, ${incarnation}, value ->> '$.repository',
              value ->> '$.kind', value ->> '$.key', value ->> '$.generation',
              value ->> '$.revision', value ->> '$.body', ${now}
            FROM json_each(${JSON.stringify(stored)})
            WHERE value ->> '$.kind' <> 'receipt' OR value ->> '$.revision' >
              coalesce((SELECT ${hubReportCheckpoints.acknowledgement}
                FROM ${hubReportCheckpoints}
                WHERE ${hubReportCheckpoints.partition} = ${partition}
                  AND ${hubReportCheckpoints.incarnation} = ${incarnation}), 0)
          `)
        : insert.values(stored);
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
        statements: [seen, old, retire, write, checkpoint],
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
          // A page may mix an already accepted revision with fresh rows.
          // The upsert leaves each equal row untouched, including an expired body.
          if (!prior) retire.run();
          write.run();
          checkpoint.run();
          return { stale: false, acknowledgement } as const;
        },
      });
    }),
  ];
}
