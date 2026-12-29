/**
 * Drizzle storage implementations for the hub's source feed (`/feed`),
 * per-partition projections and viewer-grant auditing
 * (`plugin/hub/core/feed-operations.ts`).
 *
 * Every statement filters on `partition` first and uses an index (verified
 * by `plugin/hub/storage/__tests__/contract.ts` with zero table scans).
 */
import { dropped } from "../../shared/dropped.ts";
import { attempt, Defect, failed, ok } from "../../shared/outcome.ts";
import {
  and,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  sql,
} from "../../shared/vendor/drizzle.mjs";
import {
  foldHostRepoRecords,
  type HostRepoProjection,
  PROJECTION_KINDS,
  PROJECTION_ROW_LIMITS,
} from "../core/feed-fold.ts";
import {
  diffViewerGrants,
  parseGrantRepositories,
  serializeGrantRepositories,
  type ViewerGrant,
} from "../core/feed-grants.ts";
import {
  readActiveIncarnation,
  readHostChanges,
  readHostOutcomes,
  readHostProjections,
  readHostReceipt,
  readHostThreadRecords,
  readViewerGrants,
  rebuildHostProjections,
  syncViewerGrants,
} from "../core/feed-operations.ts";
import { LINE_PART_KIND } from "../core/host-wire.ts";
import { type HubDatabase, implement } from "./prepared.ts";
import { assembleLine } from "./reports.ts";
import {
  hubEnrollmentAudit,
  hubFeedProjections,
  hubReportCheckpoints,
  hubReports,
  hubViewerGrants,
} from "./schema.ts";

const LINE_KIND = "line";
const PROJECTION_KIND_LIST = [...PROJECTION_KINDS];
const THREAD_KIND_LIST = [
  "correspondence",
  "launch",
  "pickup-progress",
  "outcome",
  "drive-ledger",
];

function isTime(value: unknown): value is number {
  return Number.isSafeInteger(value);
}

function parseProjection(text: string): HostRepoProjection | null {
  const parsed = attempt(
    "invalid",
    "stored projection is not JSON",
    (): unknown => JSON.parse(text),
  );
  if (!parsed.ok) {
    dropped(
      parsed.failure.cause ?? parsed.failure,
      "stored feed projection JSON could not be parsed; rebuilding from hub_reports",
    );
    return null;
  }
  if (typeof parsed.value !== "object" || parsed.value === null) {
    dropped(
      parsed.value,
      "stored feed projection had non-object shape; rebuilding from hub_reports",
    );
    return null;
  }
  return parsed.value as HostRepoProjection;
}

function decodeStoredGrant(
  viewer: string,
  encoded: string,
): ViewerGrant | null {
  const parsed = parseGrantRepositories(encoded);
  if (!parsed.ok) {
    dropped(
      new Defect(`stored viewer grant for ${viewer} is malformed`, {
        cause: parsed.failure.cause ?? parsed.failure,
      }),
      "a malformed viewer grant row grants nothing; the other viewers keep theirs",
    );
    return null;
  }
  return { viewer, repositories: parsed.value };
}

const syncViewerGrantsImpl = implement(
  syncViewerGrants,
  (db, partition, { grants, actor, now }) => {
    if (!isTime(now))
      return failed("refused", "syncViewerGrants: now is no time");
    const readExisting = db
      .select({
        viewer: hubViewerGrants.viewer,
        repositories: hubViewerGrants.repositories,
      })
      .from(hubViewerGrants)
      .where(eq(hubViewerGrants.partition, partition))
      .prepare();
    const removeViewer = db
      .delete(hubViewerGrants)
      .where(
        and(
          eq(hubViewerGrants.partition, partition),
          eq(hubViewerGrants.viewer, sql.placeholder("viewer")),
        ),
      )
      .prepare();
    const upsertViewer = db
      .insert(hubViewerGrants)
      .values({
        partition,
        viewer: sql.placeholder("viewer"),
        repositories: sql.placeholder("repositories"),
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [hubViewerGrants.partition, hubViewerGrants.viewer],
        set: {
          repositories: sql`excluded.repositories`,
          updatedAt: sql`excluded.updated_at`,
        },
      })
      .prepare();
    const insertAudit = db
      .insert(hubEnrollmentAudit)
      .values({
        partition,
        id: sql.placeholder("id"),
        subject: sql.placeholder("subject"),
        event: sql.placeholder("event"),
        actor,
        details: sql.placeholder("details"),
        occurredAt: now,
      })
      .prepare();
    return ok({
      statements: [readExisting, removeViewer, upsertViewer, insertAudit],
      run: () => {
        // A malformed row stands as an empty grant, so the diff rewrites or
        // removes it.
        const previous: ViewerGrant[] = readExisting.all().map(
          (row) =>
            decodeStoredGrant(row.viewer, row.repositories) ?? {
              viewer: row.viewer,
              repositories: [],
            },
        );
        const changes = diffViewerGrants(previous, grants);
        for (const change of changes) {
          if (change.after === null) {
            removeViewer.run({ viewer: change.viewer });
          } else {
            upsertViewer.run({
              viewer: change.viewer,
              repositories: serializeGrantRepositories(change.after),
            });
          }
          insertAudit.run({
            id: crypto.randomUUID(),
            subject: change.viewer,
            event: change.event,
            details: JSON.stringify({
              before: change.before,
              after: change.after,
            }),
          });
        }
        return { changes };
      },
    });
  },
);

const readViewerGrantsImpl = implement(readViewerGrants, (db, partition) => {
  const read = db
    .select({
      viewer: hubViewerGrants.viewer,
      repositories: hubViewerGrants.repositories,
    })
    .from(hubViewerGrants)
    .where(eq(hubViewerGrants.partition, partition))
    .orderBy(hubViewerGrants.viewer)
    .prepare();
  return ok({
    statements: [read],
    run: () =>
      read
        .all()
        .flatMap(
          (row) => decodeStoredGrant(row.viewer, row.repositories) ?? [],
        ),
  });
});

const readActiveIncarnationImpl = implement(
  readActiveIncarnation,
  (db, partition) => {
    const read = db
      .select({
        incarnation: hubReportCheckpoints.incarnation,
        acknowledgement: hubReportCheckpoints.acknowledgement,
      })
      .from(hubReportCheckpoints)
      .where(
        and(
          eq(hubReportCheckpoints.partition, partition),
          isNull(hubReportCheckpoints.retiredAt),
        ),
      )
      .orderBy(sql`${hubReportCheckpoints.acknowledgement} DESC`)
      .limit(1)
      .prepare();
    return ok({
      statements: [read],
      run: () => read.get() ?? null,
    });
  },
);

const readHostProjectionsImpl = implement(
  readHostProjections,
  (db, partition, { repositories }) => {
    const filter =
      repositories !== undefined && repositories.length > 0
        ? and(
            eq(hubFeedProjections.partition, partition),
            inArray(hubFeedProjections.repository, [...repositories]),
          )
        : eq(hubFeedProjections.partition, partition);
    const read = db
      .select({
        body: hubFeedProjections.body,
        foldVersion: hubFeedProjections.foldVersion,
        incarnation: hubFeedProjections.incarnation,
      })
      .from(hubFeedProjections)
      .where(filter)
      .orderBy(hubFeedProjections.repository)
      .prepare();
    return ok({
      statements: [read],
      run: () => {
        const projections: HostRepoProjection[] = [];
        for (const row of read.all()) {
          const parsed = parseProjection(row.body);
          if (parsed !== null)
            projections.push({
              ...parsed,
              foldVersion: row.foldVersion,
              incarnation: row.incarnation,
            });
        }
        return projections;
      },
    });
  },
);

interface ReportProjectionRow {
  readonly repository: string;
  readonly kind: string;
  readonly key: string;
  readonly generation: number;
  readonly revision: number;
  readonly body: string | null;
  readonly reportedAt: number;
}

function buildRepoProjection(
  host: string,
  incarnation: string,
  repository: string,
  repoRows: readonly ReportProjectionRow[],
): HostRepoProjection {
  const lineCandidates = repoRows.filter(
    (r) => r.kind === "line" || r.kind === LINE_PART_KIND,
  );
  const line = lineCandidates.length > 0 ? assembleLine(lineCandidates) : null;
  let lineRevision = 0;
  let lineReportedAt = 0;
  for (const lr of lineCandidates) {
    if (lr.revision > lineRevision) lineRevision = lr.revision;
    if (lr.reportedAt > lineReportedAt) lineReportedAt = lr.reportedAt;
  }
  const nonLine = repoRows.filter(
    (r) => r.kind !== "line" && r.kind !== LINE_PART_KIND,
  );
  return foldHostRepoRecords({
    host,
    incarnation,
    repository,
    line,
    lineRevision,
    lineReportedAt,
    rows: nonLine,
  });
}

const rebuildHostProjectionsImpl = implement(
  rebuildHostProjections,
  (db, partition, { host, incarnation, repositories, now }) => {
    if (!isTime(now))
      return failed("refused", "rebuildHostProjections: now is no time");
    const hasRepos = repositories !== undefined && repositories.length > 0;
    const columns = {
      repository: hubReports.repository,
      kind: hubReports.kind,
      key: hubReports.key,
      generation: hubReports.generation,
      revision: hubReports.revision,
      body: hubReports.body,
      reportedAt: hubReports.reportedAt,
    };
    const inIncarnation = and(
      eq(hubReports.partition, partition),
      eq(hubReports.incarnation, incarnation),
    );
    const readRepositories = db
      .selectDistinct({ repository: hubReports.repository })
      .from(hubReports)
      .where(and(inIncarnation, inArray(hubReports.kind, PROJECTION_KIND_LIST)))
      .prepare();
    const readLine = db
      .select(columns)
      .from(hubReports)
      .where(
        and(
          inIncarnation,
          eq(hubReports.repository, sql.placeholder("repository")),
          inArray(hubReports.kind, [LINE_KIND, LINE_PART_KIND]),
          isNotNull(hubReports.body),
        ),
      )
      .prepare();
    const readNewest = db
      .select(columns)
      .from(hubReports)
      .where(
        and(
          inIncarnation,
          eq(hubReports.repository, sql.placeholder("repository")),
          eq(hubReports.kind, sql.placeholder("kind")),
          isNotNull(hubReports.body),
        ),
      )
      .orderBy(sql`${hubReports.revision} DESC`)
      .limit(sql.placeholder("limit"))
      .prepare();
    const upsert = db
      .insert(hubFeedProjections)
      .values({
        partition,
        repository: sql.placeholder("repository"),
        incarnation,
        foldVersion: sql.placeholder("foldVersion"),
        revision: sql.placeholder("revision"),
        updatedAt: now,
        body: sql.placeholder("body"),
      })
      .onConflictDoUpdate({
        target: [hubFeedProjections.partition, hubFeedProjections.repository],
        set: {
          incarnation: sql`excluded.incarnation`,
          foldVersion: sql`excluded.fold_version`,
          revision: sql`excluded.revision`,
          updatedAt: sql`excluded.updated_at`,
          body: sql`excluded.body`,
        },
      })
      .prepare();
    return ok({
      statements: [readRepositories, readLine, readNewest, upsert],
      run: () => {
        const targetRepos = hasRepos
          ? [...new Set(repositories)]
          : readRepositories.all().map((row) => row.repository);
        const projections: HostRepoProjection[] = [];
        for (const repository of targetRepos) {
          const projection = buildRepoProjection(
            host,
            incarnation,
            repository,
            [
              ...readLine.all({ repository }),
              ...(
                Object.keys(PROJECTION_ROW_LIMITS) as Array<
                  keyof typeof PROJECTION_ROW_LIMITS
                >
              ).flatMap((kind) =>
                readNewest.all({
                  repository,
                  kind,
                  limit: PROJECTION_ROW_LIMITS[kind],
                }),
              ),
            ],
          );
          upsert.run({
            repository,
            foldVersion: projection.foldVersion,
            revision: projection.revision,
            body: JSON.stringify(projection),
          });
          projections.push(projection);
        }
        projections.sort((a, b) => a.repository.localeCompare(b.repository));
        return projections;
      },
    });
  },
);

const REPORT_RECORD_COLUMNS = {
  kind: hubReports.kind,
  key: hubReports.key,
  generation: hubReports.generation,
  revision: hubReports.revision,
  reportedAt: hubReports.reportedAt,
  body: hubReports.body,
};

function withBody<T extends { body: string | null }>(
  rows: readonly T[],
): Array<T & { body: string }> {
  return rows.filter((row): row is T & { body: string } => row.body !== null);
}

const REPORTED_AT_DESC = sql`${hubReports.reportedAt} DESC`;

function isPositiveLimit(limit: unknown): limit is number {
  return Number.isSafeInteger(limit) && (limit as number) > 0;
}

const readHostChangesImpl = implement(
  readHostChanges,
  (db, partition, { incarnation, afterRevision, limit }) => {
    if (!isPositiveLimit(limit))
      return failed("refused", "readHostChanges: limit must be above 0");
    const read = db
      .select({
        incarnation: hubReports.incarnation,
        repository: hubReports.repository,
        ...REPORT_RECORD_COLUMNS,
      })
      .from(hubReports)
      .where(
        and(
          eq(hubReports.partition, partition),
          eq(hubReports.incarnation, incarnation),
          gt(hubReports.revision, afterRevision),
        ),
      )
      .orderBy(hubReports.revision)
      .limit(limit)
      .prepare();
    return ok({
      statements: [read],
      run: () => read.all(),
    });
  },
);

const readHostOutcomesImpl = implement(
  readHostOutcomes,
  (db, partition, { fromMs, toMs, limit, repositories, offset = 0 }) => {
    if (
      !isTime(fromMs) ||
      !isTime(toMs) ||
      !Number.isSafeInteger(limit) ||
      limit <= 0 ||
      !Number.isSafeInteger(offset) ||
      offset < 0
    )
      return failed(
        "refused",
        "readHostOutcomes: fromMs, toMs must be whole ms and limit above 0",
      );
    const read = db
      .select({
        repository: hubReports.repository,
        key: hubReports.key,
        revision: hubReports.revision,
        reportedAt: hubReports.reportedAt,
        body: hubReports.body,
      })
      .from(hubReports)
      .where(
        and(
          eq(hubReports.partition, partition),
          eq(hubReports.kind, "outcome"),
          gte(hubReports.reportedAt, fromMs),
          lte(hubReports.reportedAt, toMs),
          isNotNull(hubReports.body),
          repositories === undefined
            ? undefined
            : inArray(hubReports.repository, [...repositories]),
        ),
      )
      .orderBy(REPORTED_AT_DESC)
      .limit(limit)
      .offset(offset)
      .prepare();
    return ok({
      statements: [read],
      run: () => withBody(read.all()),
    });
  },
);

const readHostReceiptImpl = implement(
  readHostReceipt,
  (db, partition, { runId }) => {
    const read = db
      .select({
        incarnation: hubReports.incarnation,
        repository: hubReports.repository,
        reportedAt: hubReports.reportedAt,
        body: hubReports.body,
      })
      .from(hubReports)
      .where(
        and(
          eq(hubReports.partition, partition),
          eq(hubReports.kind, "receipt"),
          eq(hubReports.key, runId),
          isNotNull(hubReports.body),
        ),
      )
      .orderBy(hubReports.repository)
      .prepare();
    return ok({
      statements: [read],
      run: () => withBody(read.all()),
    });
  },
);

const readHostThreadRecordsImpl = implement(
  readHostThreadRecords,
  (db, partition, { incarnation, repository, limit }) => {
    if (!isPositiveLimit(limit))
      return failed("refused", "readHostThreadRecords: limit must be above 0");
    const read = db
      .select(REPORT_RECORD_COLUMNS)
      .from(hubReports)
      .where(
        and(
          eq(hubReports.partition, partition),
          eq(hubReports.incarnation, incarnation),
          eq(hubReports.repository, repository),
          inArray(hubReports.kind, THREAD_KIND_LIST),
          isNotNull(hubReports.body),
        ),
      )
      .orderBy(REPORTED_AT_DESC)
      .limit(limit)
      .prepare();
    return ok({
      statements: [read],
      run: () => read.all(),
    });
  },
);

export const FEED_TRIMMABLE = {
  hub_feed_projections: {
    table: hubFeedProjections,
    partition: hubFeedProjections.partition,
    columns: { updated_at: hubFeedProjections.updatedAt },
  },
};

export function feedOperations(_db?: HubDatabase) {
  return [
    syncViewerGrantsImpl,
    readViewerGrantsImpl,
    readActiveIncarnationImpl,
    readHostProjectionsImpl,
    rebuildHostProjectionsImpl,
    readHostChangesImpl,
    readHostOutcomesImpl,
    readHostReceiptImpl,
    readHostThreadRecordsImpl,
  ];
}
