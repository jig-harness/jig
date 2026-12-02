/**
 * The steward's widened `rerun-checks` record: the tick re-runs the failed
 * jobs of one failed workflow run on a converged pull request's head, once
 * per run. Every guard is read from the forge and the tick's own records,
 * never from the steward's words: the run ended failed, its commit is the
 * pull request's head, and either each failed job passed on the base or on
 * another run of that head, or the CI-infrastructure classifier
 * (`shared/ci-infra.ts`) reads the run's failed log as the infrastructure's.
 */
import { createHash } from "node:crypto";
import { readInfrastructure } from "../../shared/ci-infra.ts";
import type { Failure, Outcome } from "../../shared/outcome.ts";
import { stateRoot } from "../receipts.ts";
import { stateDb } from "./state.ts";
import type {
  CheckHistory,
  PullRequestChecks,
} from "./steward-evidence-forge.ts";
import { refuseStewardRecord } from "./steward.ts";

/** One run's reading and the jobs that failed in its latest attempt. */
export interface WorkflowRunReading {
  id: number;
  /** The commit the run ran on. */
  head: string;
  status: string;
  conclusion: string | null;
  url: string;
  /** The names of the jobs whose latest attempt failed. */
  failedJobs: string[];
}

/**
 * The forge as the guard reads and writes it. A read the tick's forge
 * allowance has no room for answers `null`, and the record waits for a
 * later tick.
 */
export interface RerunForge {
  run(id: number): Promise<Outcome<WorkflowRunReading, "unreadable"> | null>;
  history(pr: number): Promise<Outcome<PullRequestChecks, "unreadable"> | null>;
  /** The run's failed steps' log, `gh run view --log-failed`'s form. */
  log(id: number): Promise<Outcome<string, "unreadable"> | null>;
  rerun(id: number): Promise<Outcome<void, "refused">>;
  comment(pr: number, body: string): Promise<Outcome<void, "refused">>;
}

export interface RerunInput {
  repo: string;
  /** The kept record's id. */
  record: number;
  pr: number;
  run: number;
  /** Whether the host remit and the repository's autonomy ceiling permit the kind. */
  allowed: boolean;
  root?: string;
}

/** Why the guard read the failure as passing. */
export type RerunWhy = "history" | "infrastructure";

export type RerunResult =
  | { kind: "refused"; reason: string }
  | { kind: "framed" }
  | { kind: "wait"; reason: string; failure?: Failure }
  | { kind: "claimed" }
  | {
      kind: "rerun";
      why: RerunWhy;
      comment: Outcome<void, "refused">;
    };

/** The reads one record may cost beyond the pull request's check history: the run with its jobs, and the failed log. */
export const STEWARD_RERUN_READS = 3;

const FAILED = new Set([
  "failure",
  "timed_out",
  "cancelled",
  "startup_failure",
]);

const passed = (conclusion: string | null) => conclusion === "success";

/** A check conclusion that belongs to `run` (any attempt of it): its link names the run. */
function inRun(url: string | undefined, run: number): boolean {
  return url !== undefined && url.includes(`/actions/runs/${run}/`);
}

/**
 * Whether every failed job of `run` passed on the pull request's base, or on
 * another run of the same head: by name, from a check source the forge
 * named. A truncated history, or a job the history does not name, proves
 * nothing.
 */
export function historyPasses(
  failedJobs: readonly string[],
  checks: Pick<PullRequestChecks, "truncated" | "failing" | "failures">,
  run: number,
): boolean {
  if (checks.truncated || failedJobs.length === 0) return false;
  const histories: readonly CheckHistory[] = [
    ...checks.failing,
    ...(checks.failures ?? []),
  ];
  return failedJobs.every((job) =>
    histories.some(
      (history) =>
        history.name === job &&
        history.source !== undefined &&
        history.source !== "check:unknown" &&
        (history.base.some((c) => passed(c.conclusion)) ||
          history.head.some(
            (c) =>
              passed(c.conclusion) && c.url !== undefined && !inRun(c.url, run),
          )),
    ),
  );
}

/** A record of this kind that re-ran `run`'s failed jobs already; another record is refused. */
export function stewardReranRun(
  repo: string,
  run: number,
  root = stateRoot(),
): boolean {
  return (
    stateDb(root)
      .query(
        `SELECT 1 FROM steward_records
         WHERE repo = ? AND json_extract(value, '$.kind') = 'rerun-checks'
           AND json_extract(value, '$.run') = ? AND effect = 'rerun'
         LIMIT 1`,
      )
      .get(repo, String(run)) !== null
  );
}

/** Spend the record on `run`, atomically with the once-per-run check. */
function reserveRerun(
  id: number,
  repo: string,
  run: number,
  nowMs: number,
  root: string,
): "reserved" | "run" | "claimed" {
  const db = stateDb(root);
  return db
    .transaction(() => {
      if (stewardReranRun(repo, run, root)) return "run" as const;
      return db
        .query(
          "UPDATE steward_records SET applied = 1, effect = 'rerun', effect_at_ms = ? WHERE id = ? AND applied = 0",
        )
        .run(nowMs, id).changes === 1
        ? ("reserved" as const)
        : ("claimed" as const);
    })
    .immediate();
}

/** Give the record back when the forge did not take the re-run, so a later tick may try again. */
function releaseRerun(id: number, root: string): void {
  stateDb(root)
    .query(
      "UPDATE steward_records SET applied = 0, effect = NULL, effect_at_ms = NULL WHERE id = ? AND effect = 'rerun'",
    )
    .run(id);
}

/** The fixed comment the tick posts on the pull request once it re-ran `run`'s failed jobs. */
export function rerunAnnouncement(
  run: WorkflowRunReading,
  why: RerunWhy,
): string {
  const witness = createHash("sha256")
    .update(`${run.id} ${run.head}`)
    .digest("hex")
    .slice(0, 12);
  const because =
    why === "history"
      ? "each failed job passed on the base or on another run of this head"
      : "the CI-infrastructure classifier read the failed log as the infrastructure's, not the code's";
  return (
    `Jig re-ran the failed jobs of workflow run ${run.id} once, at head ${run.head.slice(0, 12)}, because ${because}. ` +
    "The steward re-runs a run at most once; a failure that repeats is left to the drive or a person. " +
    `To reverse it, cancel the re-run from the run's page: ${run.url}. ` +
    `Re-run reference: ${witness}.`
  );
}

/** Check a kept `rerun-checks` record against today's facts, and re-run the run's failed jobs when every guard holds. */
export async function applyRerunChecks(
  input: RerunInput,
  forge: RerunForge,
  nowMs: number,
): Promise<RerunResult> {
  const root = input.root ?? stateRoot();
  const refuse = (reason: string, facts: string): RerunResult => {
    refuseStewardRecord(input.record, { reason, facts }, root);
    return { kind: "refused", reason };
  };
  const at = `run ${input.run}, PR #${input.pr}`;
  if (stewardReranRun(input.repo, input.run, root))
    return refuse("the steward already re-ran this run's failed jobs", at);
  if (!input.allowed) return { kind: "framed" };
  const run = await forge.run(input.run);
  if (run === null) return roomless();
  if (!run.ok) return unread(run.failure);
  if (
    run.value.status !== "completed" ||
    !FAILED.has(run.value.conclusion ?? "")
  )
    return refuse("the run did not end failed", at);
  const history = await forge.history(input.pr);
  if (history === null) return roomless();
  if (!history.ok) return unread(history.failure);
  const facts = `${at}, head ${run.value.head}`;
  if (run.value.head !== history.value.head)
    return refuse("the run's commit is not the pull request's head", facts);
  let why: RerunWhy | null = historyPasses(
    run.value.failedJobs,
    history.value,
    input.run,
  )
    ? "history"
    : null;
  if (why === null) {
    const log = await forge.log(input.run);
    if (log === null) return roomless();
    if (!log.ok) return unread(log.failure);
    if (readInfrastructure(log.value).infrastructure) why = "infrastructure";
  }
  if (why === null)
    return refuse(
      "the failure reads as a regression: no failed job passed elsewhere and the log is not the infrastructure's",
      facts,
    );
  switch (reserveRerun(input.record, input.repo, input.run, nowMs, root)) {
    case "run":
      return refuse("the steward already re-ran this run's failed jobs", facts);
    case "claimed":
      return { kind: "claimed" };
  }
  const asked = await forge.rerun(input.run);
  if (!asked.ok) {
    releaseRerun(input.record, root);
    return {
      kind: "wait",
      reason: `the forge did not take the re-run: ${asked.failure.reason}`,
      failure: asked.failure,
    };
  }
  const comment = await forge.comment(
    input.pr,
    rerunAnnouncement(run.value, why),
  );
  return { kind: "rerun", why, comment };
}

function roomless(): RerunResult {
  return {
    kind: "wait",
    reason:
      "the tick's steward forge-read allowance has no room for the rerun-checks reads; the proposal waits for the next tick",
  };
}

function unread(failure: Failure): RerunResult {
  return { kind: "wait", reason: failure.reason, failure };
}
