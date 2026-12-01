import { ok } from "../../shared/outcome.ts";
import { and, eq, or, sql } from "../../shared/vendor/drizzle.mjs";
import { readCheckpoint, writeReport } from "../core/host-operations.ts";
import { implement } from "./prepared.ts";
import { hubReportCheckpoints, hubReports } from "./schema.ts";

export function reportOperations() {
  return [
    implement(readCheckpoint, (db, partition, { incarnation }) => {
      const read = db
        .select({ acknowledgement: hubReportCheckpoints.acknowledgement })
        .from(hubReportCheckpoints)
        .where(
          and(
            eq(hubReportCheckpoints.partition, partition),
            eq(hubReportCheckpoints.incarnation, incarnation),
          ),
        )
        .prepare();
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
      const write = db
        .insert(hubReports)
        .values(stored)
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
        statements: [old, write, checkpoint],
        run: () => {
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
          write.run();
          checkpoint.run();
          return { stale: false, acknowledgement } as const;
        },
      });
    }),
  ];
}
