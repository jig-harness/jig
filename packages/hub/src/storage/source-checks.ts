// Scope: the check state of one commit, from the observations bound to it. A
// trusted read carries the commit's complete current set, so its newest
// revision is the whole answer; connector reports only fill in before one.
import { isCiObservation } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { HubStorageError, type Queries, storedInteger } from "./connection.ts";
import { canonicalJson, parseStoredJson } from "./records.ts";
import { newestConfirmation } from "./source-events.ts";
import type { FamilyRevision, SourceCoverage } from "./source-model.ts";

interface Check {
  readonly name: string;
  readonly checkName: string;
  readonly run: string;
  readonly attempt: number;
  readonly status: string;
  readonly coverage: SourceCoverage;
  readonly revision: number;
}

interface HeadChecks {
  /** Null when a trusted read found that the commit has no check. */
  readonly status: string | null;
  readonly decided: FamilyRevision;
}

const COMMIT_TARGET = /^\["commit","([a-f0-9]{40})"\]$/;

/** The commit a check target names, or undefined for any other target. */
export function commitOf(target: string): string | undefined {
  return COMMIT_TARGET.exec(target)?.[1];
}

/** The first status present decides the head; an unlisted one is unknown. */
const PRECEDENCE = ["failed", "cancelled", "running", "queued"] as const;

function storedCoverage(value: unknown): SourceCoverage {
  if (value !== "complete" && value !== "partial" && value !== "unknown")
    throw new HubStorageError("invalid-database", "invalid stored check");
  return value;
}

function decodeCheck(row: {
  readonly revision: bigint;
  readonly coverage: string;
  readonly details: string;
}): Check {
  const details = parseStoredJson(row.details);
  const observation =
    typeof details === "object" && details !== null && "observation" in details
      ? details.observation
      : undefined;
  if (!isCiObservation(observation))
    throw new HubStorageError("invalid-database", "invalid stored check");
  return {
    name: canonicalJson([observation.provider, observation.checkName]),
    checkName: observation.checkName,
    run: observation.runId,
    attempt: observation.runAttempt,
    status: observation.status,
    coverage: storedCoverage(row.coverage),
    revision: storedInteger(row.revision, "observation.revision", 1),
  };
}

/** Keep the latest attempt of each run of a check, at its latest revision. */
function latestAttempts(checks: readonly Check[]): readonly Check[] {
  const latest = new Map<string, Check>();
  for (const check of checks) {
    const key = canonicalJson([check.name, check.run]);
    const prior = latest.get(key);
    if (
      !prior ||
      check.attempt > prior.attempt ||
      (check.attempt === prior.attempt && check.revision > prior.revision)
    )
      latest.set(key, check);
  }
  return [...latest.values()];
}

function worstCoverage(checks: readonly Check[]): SourceCoverage {
  if (checks.every(({ coverage }) => coverage === "complete"))
    return "complete";
  return checks.some(({ coverage }) => coverage === "unknown")
    ? "unknown"
    : "partial";
}

function settled(checks: readonly Check[], coverage: SourceCoverage): string {
  const seen = PRECEDENCE.find((status) =>
    checks.some((check) => check.status === status),
  );
  // A check nobody reported may have failed, so only a complete set passes.
  return seen ?? (coverage === "complete" ? "passed" : "unknown");
}

/** The checks of one trusted read, or every connector report. */
function reports(
  db: Queries,
  partition: string,
  target: string,
  confirmedRevision?: number,
): readonly Check[] {
  const prefix = confirmedRevision === undefined ? "connector:" : "trusted:";
  return db
    .all<{ revision: bigint; coverage: string; details: string }>(
      sql`SELECT revision,coverage,details FROM observation
        WHERE p=${partition} AND binding=${target} AND source='ci'
          AND substr(event_id,1,${prefix.length})=${prefix}
          AND (${confirmedRevision ?? null} IS NULL OR revision=${confirmedRevision ?? null})
        ORDER BY observed_ms DESC,revision DESC`,
    )
    .map(decodeCheck);
}

/** Every trusted read and connector report of a commit's checks, newest first. */
function everyReport(
  db: Queries,
  partition: string,
  target: string,
): readonly Check[] {
  return db
    .all<{ revision: bigint; coverage: string; details: string }>(
      sql`SELECT revision,coverage,details FROM observation
        WHERE p=${partition} AND binding=${target} AND source='ci'
          AND (substr(event_id,1,8)='trusted:'
            OR substr(event_id,1,10)='connector:')
        ORDER BY observed_ms DESC,revision DESC`,
    )
    .map(decodeCheck);
}

/** What the newest trusted read found. With no check at all it left no
 * observation, only its confirmation. */
function confirmedChecks(
  db: Queries,
  partition: string,
  target: string,
): HeadChecks | undefined {
  const newest = newestConfirmation(db, { partition, target });
  if (!newest) return undefined;
  const revision = storedInteger(
    newest.body.sourceRevision,
    "confirmed source revision",
    1,
  );
  const coverage = storedCoverage(newest.body.coverage);
  const checks = reports(db, partition, target, revision);
  return {
    status: checks.length > 0 ? settled(checks, coverage) : null,
    decided: { revision, trust: "trusted", coverage },
  };
}

export function headChecks(
  db: Queries,
  partition: string,
  headSha: string,
): HeadChecks | undefined {
  const target = canonicalJson(["commit", headSha]);
  const confirmed = confirmedChecks(db, partition, target);
  if (confirmed) return confirmed;
  const checks = latestAttempts(reports(db, partition, target));
  if (checks.length === 0) return undefined;
  const coverage = worstCoverage(checks);
  return {
    status: settled(checks, coverage),
    decided: {
      revision: Math.max(...checks.map((check) => check.revision)),
      trust: "connector",
      coverage,
    },
  };
}

/** The failed checks of the newest completed run of each check on a commit.
 * A check that is still running or queued on that commit does not hide the
 * completed run before it; a check absent from the newest trusted read is no
 * longer on the commit. */
export function failedCommitChecks(
  db: Queries,
  partition: string,
  headSha: string,
): ReadonlySet<string> {
  const target = canonicalJson(["commit", headSha]);
  const confirmed = newestConfirmation(db, { partition, target });
  let current: ReadonlySet<string> | undefined;
  if (confirmed) {
    const revision = storedInteger(
      confirmed.body.sourceRevision,
      "confirmed source revision",
      1,
    );
    current = new Set(
      reports(db, partition, target, revision).map(
        ({ checkName }) => checkName,
      ),
    );
  }
  const completed = new Map<string, string>();
  for (const { checkName, status } of everyReport(db, partition, target)) {
    if (current && !current.has(checkName)) continue;
    if (status === "running" || status === "queued") continue;
    if (!completed.has(checkName)) completed.set(checkName, status);
  }
  return new Set(
    [...completed]
      .filter(([, status]) => status === "failed")
      .map(([name]) => name),
  );
}
