// Scope: the open attempts of one host, grouped by the stage of work their
// offer named. A pickup is an issue offer, a repair or review round names its
// task, and a follow-up names its merge.
import { sql } from "drizzle-orm/sql";
import type { Queries } from "./connection.ts";
import { parseStoredJson } from "./records.ts";

export const HOST_STAGES = ["pickup", "repair", "followup", "review"] as const;
export type HostStage = (typeof HOST_STAGES)[number];

export interface StageAttempts {
  readonly held: number;
  readonly running: number;
}

export interface HostAttemptStages {
  readonly held: number;
  readonly running: number;
  readonly stages: Readonly<Record<HostStage, StageAttempts>>;
}

interface AttemptRow {
  readonly work_id: string;
  readonly proposal: string | null;
  readonly payload: string | null;
}

/** The stage of a round with this task. */
export function stageOfRound(task: string): "review" | "repair" {
  return task === "review.respond" ? "review" : "repair";
}

/** A stored offer's stage, or the work's own stage when it has no offer. */
export function stageOfAttempt(
  workId: string,
  payload: string | null,
): HostStage {
  if (payload !== null) {
    const stored = parseStoredJson(payload);
    const body =
      typeof stored === "object" && stored !== null
        ? (stored as {
            readonly followup?: unknown;
            readonly round?: { readonly task?: unknown };
          })
        : {};
    if (body.followup) return "followup";
    const task = body.round?.task;
    if (task !== undefined)
      return typeof task === "string" ? stageOfRound(task) : "repair";
  }
  return workId.startsWith("pull:") ? "repair" : "pickup";
}

/** Every open attempt of the host, by its stage. */
export function openAttemptStages(
  db: Queries,
  hostId: string,
): HostAttemptStages {
  const rows = db.all<AttemptRow>(
    sql`SELECT a.work_id,a.proposal,o.payload FROM attempt a
      LEFT JOIN attempt_recovery r ON r.p=a.p AND r.work_id=a.work_id
        AND r.attempt_no=a.attempt_no
      LEFT JOIN offer o ON o.p=r.p AND o.offer_id=r.offer_id
      WHERE a.p='work' AND a.host_id=${hostId} AND a.terminal IS NULL`,
  );
  const stages = Object.fromEntries(
    HOST_STAGES.map((stage) => [stage, { held: 0, running: 0 }]),
  ) as Record<HostStage, { held: number; running: number }>;
  let held = 0;
  let running = 0;
  for (const row of rows) {
    held += 1;
    const stage = stageOfAttempt(row.work_id, row.payload);
    const count = stages[stage];
    count.held += 1;
    if (row.proposal === null) {
      running += 1;
      count.running += 1;
    }
  }
  return { held, running, stages };
}
