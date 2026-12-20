// Scope: the rows that belong to the report of one run: the tokens it used, the
// context it applied and the signals it left. A list that the host left out is
// absent, which says something else than an empty one.
import { sql } from "drizzle-orm/sql";
import { type Queries, storedInteger } from "../connection.ts";
import { type Evidence, fields } from "./model.ts";

type Report = Pick<Evidence, "partition" | "source" | "eventId" | "revision">;

const ofReport = ({ partition, source, eventId, revision }: Report) =>
  sql`p=${partition} AND source=${source} AND event_id=${eventId} AND revision=${revision}`;

/** The tokens of one provider and model. A count nobody stated is null. */
export interface TokenLine {
  readonly provider: string;
  readonly model: string;
  readonly stage: string | null;
  readonly sourceEventId: string | null;
  readonly startedAtMs: number;
  readonly endedAtMs: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly reasoningTokens: number | null;
}

const optional = (value: bigint | null, field: string) =>
  value === null ? null : storedInteger(value, field);

/** In the order the host gave them. No line at all means no breakdown. */
export function tokenLines(tx: Queries, report: Report): TokenLine[] {
  return tx
    .all<{
      provider: string;
      model: string;
      stage: string | null;
      source_event_id: string | null;
      started_ms: bigint;
      ended_ms: bigint;
      input_tokens: bigint;
      output_tokens: bigint;
      cache_read: bigint | null;
      cache_write: bigint | null;
      reasoning: bigint | null;
    }>(
      sql`SELECT provider,model,stage,source_event_id,started_ms,ended_ms,input_tokens,output_tokens,
          cache_read,cache_write,reasoning
        FROM token_line WHERE ${ofReport(report)} ORDER BY ordinal`,
    )
    .map((row) => ({
      provider: row.provider,
      model: row.model,
      stage: row.stage,
      sourceEventId: row.source_event_id,
      startedAtMs: storedInteger(row.started_ms, "token_line.started_ms"),
      endedAtMs: storedInteger(row.ended_ms, "token_line.ended_ms"),
      inputTokens: storedInteger(row.input_tokens, "token_line.input_tokens"),
      outputTokens: storedInteger(
        row.output_tokens,
        "token_line.output_tokens",
      ),
      cacheReadTokens: optional(row.cache_read, "token_line.cache_read"),
      cacheWriteTokens: optional(row.cache_write, "token_line.cache_write"),
      reasoningTokens: optional(row.reasoning, "token_line.reasoning"),
    }));
}

export interface AppliedBundle {
  readonly bundleId: string;
  readonly repoId: string;
  readonly commitSha: string;
  readonly digest: string;
}

/** The context a run applied, or undefined when the host did not say. */
export function appliedBundles(
  tx: Queries,
  report: Report & Pick<Evidence, "details">,
): AppliedBundle[] | undefined {
  if (report.details.bundles !== true) return undefined;
  return tx.all<AppliedBundle>(
    sql`SELECT bundle_id AS bundleId,repo AS repoId,commit_sha AS commitSha,digest
      FROM applied_bundle WHERE ${ofReport(report)} ORDER BY ordinal`,
  );
}

export interface LearningSignal {
  readonly signalId: string;
  readonly category: string;
  readonly targetRef: string;
  readonly summaryDigest: string;
  /** The report with more about it, if the host named one. */
  readonly artifactId: string | null;
}

/** What a run would change about the procedure. It is advice and no approval. */
export function learningSignals(
  tx: Queries,
  report: Report & Pick<Evidence, "details">,
): LearningSignal[] {
  const artifacts = fields(report.details.signalArtifacts) ?? {};
  return tx
    .all<Omit<LearningSignal, "artifactId">>(
      sql`SELECT signal_id AS signalId,category,target_ref AS targetRef,summary_digest AS summaryDigest
        FROM learning_signal WHERE ${ofReport(report)} ORDER BY signal_id`,
    )
    .map((signal) => {
      const artifactId = artifacts[signal.signalId];
      return {
        ...signal,
        artifactId: typeof artifactId === "string" ? artifactId : null,
      };
    });
}
