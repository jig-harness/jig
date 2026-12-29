/**
 * A steward can re-run failed jobs once per run on a converged pull
 * request's head or an untagged release's releasing commit. The tick checks
 * the run, target, job history and infrastructure classification itself.
 */
import { createHash } from "node:crypto";
import { readInfrastructure } from "../../shared/ci-infra.ts";
import type { Failure, Outcome } from "../../shared/outcome.ts";
import { clearsByWaiting, outboundOf } from "../../shared/outbound/failure.ts";
import { stateRoot } from "../receipts.ts";
import { stateDb } from "./state.ts";
import type { CheckHistory, CommitChecks } from "./steward-evidence-forge.ts";
import { refuseStewardRecord } from "./steward.ts";

/** One run's reading and the jobs that failed in its latest attempt. */
export interface WorkflowRunReading {
  id: number;
  /** The commit the run ran on. */
  head: string;
  status: string;
  conclusion: string | null;
  url: string;
  /** The run's attempt: above 1 when anyone re-ran it already. */
  attempt: number;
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
  history(): Promise<Outcome<CommitChecks | null, "unreadable"> | null>;
  /** The current releasing commit, or an empty result if it is no longer owed. */
  recheckRelease?(): Promise<Outcome<string | null, "unreadable"> | null>;
  /** The run's failed steps' log, `gh run view --log-failed`'s form. */
  log(id: number): Promise<Outcome<string, "unreadable"> | null>;
  rerun(id: number): Promise<Outcome<void, "refused">>;
  comment(body: string): Promise<Outcome<void, "refused">>;
}

export type RerunInput = {
  repo: string;
  /** The kept record's id. */
  record: number;
  run: number;
  /** Whether the host remit and the repository's autonomy ceiling permit the kind. */
  allowed: boolean;
  root?: string;
} & ({ pr: number; release?: never } | { release: string; pr?: never });

/** Why the guard read the failure as passing. */
export type RerunWhy = "history" | "infrastructure";

export type RerunResult =
  | { kind: "refused"; reason: string }
  | { kind: "framed" }
  | { kind: "wait"; reason: string; failure?: Failure; write?: true }
  /** The re-run request may have landed: the record stays spent and a person checks the run. */
  | { kind: "uncertain"; reason: string }
  | { kind: "claimed" }
  | {
      kind: "rerun";
      why: RerunWhy;
      comment: Outcome<void, "refused">;
    };

/** A run's conclusions that read as failed; a cancelled run is someone's stop, never re-run. */
const FAILED = new Set(["failure", "timed_out", "startup_failure"]);

const passed = (conclusion: string | null) => conclusion === "success";

/** The workflow run a check link names, or `null` when the link is not a canonical run link. */
function runOfUrl(url: string | undefined): number | null {
  const match =
    /^https:\/\/[^/]+\/[^/]+\/[^/]+\/actions\/runs\/([1-9]\d*)(?:\/|$)/.exec(
      url ?? "",
    );
  return match === null ? null : Number(match[1]);
}

/**
 * Whether every failed job of `run` passed on the pull request's base, or on
 * another run of the same head: by name, from a check source the forge
 * named. A truncated history, or a job the history does not name, proves
 * nothing.
 */
export function historyPasses(
  failedJobs: readonly string[],
  checks: Pick<CommitChecks, "truncated" | "failing" | "failures">,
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
          history.head.some((c) => {
            const other = runOfUrl(c.url);
            return passed(c.conclusion) && other !== null && other !== run;
          })),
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

/** The fixed comment the tick posts after re-running the failed jobs. */
export function rerunAnnouncement(
  run: WorkflowRunReading,
  why: RerunWhy,
  release?: string,
): string {
  const witness = createHash("sha256")
    .update(`${run.id} ${run.head}`)
    .digest("hex")
    .slice(0, 12);
  const comparison =
    release === undefined
      ? "the base or on another run of this head"
      : "another run of the releasing commit";
  const because =
    why === "history"
      ? `each failed job passed on ${comparison}`
      : "the CI-infrastructure classifier read the failed log as an infrastructure failure";
  const where =
    release === undefined
      ? `head ${run.head.slice(0, 12)}`
      : `releasing commit ${run.head.slice(0, 12)} for ${release}`;
  const owner = release === undefined ? "the drive or a person" : "a person";
  return (
    `Jig's steward record rerun-checks re-ran the failed jobs of workflow run ${run.id} once, at ${where}, because ${because}. ` +
    `The steward re-runs a run at most once. It leaves any recurring failure to ${owner}. ` +
    `To reverse it, cancel the re-run from the run's page: ${run.url}. ` +
    `Re-run reference: ${witness}.`
  );
}

/** A read's answer: the value, or the result that ends the check (no read allowance, or a failed read). */
type Step<T> = { ok: true; value: T } | { ok: false; result: RerunResult };

function step<T>(read: Outcome<T, "unreadable"> | null): Step<T> {
  if (read === null) return { ok: false, result: roomless() };
  return read.ok ? read : { ok: false, result: unread(read.failure) };
}

/** Why the run's failure passes, read from the forge: the history first, then the failed log; `null` reads it as a regression. */
async function passingWhy(
  input: RerunInput,
  run: WorkflowRunReading,
  checks: CommitChecks,
  forge: RerunForge,
): Promise<Step<RerunWhy | null>> {
  if (historyPasses(run.failedJobs, checks, input.run))
    return { ok: true, value: "history" };
  const log = step(await forge.log(input.run));
  if (!log.ok) return log;
  const lines = log.value.split("\n");
  const everyJobLogged =
    run.failedJobs.length > 0 &&
    run.failedJobs.every((job) =>
      lines.some((line) => line.startsWith(`${job}\t`)),
    );
  return {
    ok: true,
    value:
      everyJobLogged && readInfrastructure(log.value).infrastructure
        ? "infrastructure"
        : null,
  };
}

/** Spend the record on the run and ask the forge for the re-run; a re-run the forge did not take gives the record back. */
async function rerunOnce(
  input: RerunInput & { root: string },
  run: WorkflowRunReading,
  why: RerunWhy,
  forge: RerunForge,
  nowMs: number,
): Promise<RerunResult | "run"> {
  const again = await forge.run(input.run);
  if (again === null) return roomless();
  if (!again.ok) return unread(again.failure);
  if (!endedFailed(again.value) || again.value.attempt !== 1)
    return {
      kind: "refused",
      reason:
        "the run changed while the guard read it: it was re-run or is no longer failed",
    };
  if (again.value.id !== run.id || again.value.head !== run.head)
    return {
      kind: "refused",
      reason: "the run or its commit changed while the guard read it",
    };
  if (input.release !== undefined) {
    const current = step((await forge.recheckRelease?.()) ?? null);
    if (!current.ok) return current.result;
    if (current.value !== run.head)
      return refuse(
        input,
        "the release is no longer untagged at the run's commit",
        `head ${run.head}`,
      );
  }
  const reserved = reserveRerun(
    input.record,
    input.repo,
    input.run,
    nowMs,
    input.root,
  );
  if (reserved === "run") return "run";
  if (reserved === "claimed") return { kind: "claimed" };
  const asked = await forge.rerun(input.run);
  if (!asked.ok) return rerunFailed(input, asked.failure);
  const comment = await forge.comment(
    rerunAnnouncement(run, why, input.release),
  );
  return { kind: "rerun", why, comment };
}

/**
 * A re-run request the forge did not answer with success. One whose request
 * left before its answer was lost may have landed: the record stays spent,
 * so the run is never re-run twice, and a person checks it. A refusal that
 * waiting does not clear (no permission, a run too old) refuses the record;
 * any other failure gives it back for a later tick.
 */
function rerunFailed(
  input: RerunInput & { root: string },
  failure: Failure,
): RerunResult {
  const outbound = outboundOf(failure);
  if (outbound?.sent === true)
    return {
      kind: "uncertain",
      reason: `the re-run request for run ${input.run} got no answer and may have landed: ${failure.reason}`,
    };
  releaseRerun(input.record, input.root);
  if (outbound !== null && !clearsByWaiting(outbound.code))
    return refuse(input, `the forge refused the re-run: ${failure.reason}`);
  return {
    kind: "wait",
    reason: `the forge did not take the re-run: ${failure.reason}`,
    failure,
    write: true,
  };
}

function recordFacts(input: RerunInput): string {
  const target =
    input.release === undefined
      ? `PR #${input.pr}`
      : `release ${input.release}`;
  return `run ${input.run}, ${target}`;
}

function refuse(
  input: RerunInput & { root: string },
  reason: string,
  detail?: string,
): RerunResult {
  const facts = recordFacts(input);
  refuseStewardRecord(
    input.record,
    { reason, facts: detail === undefined ? facts : `${facts}, ${detail}` },
    input.root,
  );
  return { kind: "refused", reason };
}

const ALREADY = "the steward already re-ran this run's failed jobs";

/** Check a kept `rerun-checks` record against today's facts, and re-run the run's failed jobs when every guard holds. */
export async function applyRerunChecks(
  input: RerunInput,
  forge: RerunForge,
  nowMs: number,
): Promise<RerunResult> {
  const checked = { ...input, root: input.root ?? stateRoot() };
  if (stewardReranRun(input.repo, input.run, checked.root))
    return refuse(checked, ALREADY);
  if (!input.allowed) return { kind: "framed" };
  const run = step(await forge.run(input.run));
  if (!run.ok) return run.result;
  if (!endedFailed(run.value))
    return refuse(checked, "the run did not end failed");
  if (run.value.id !== input.run)
    return refuse(checked, "the forge answered for another run");
  if (run.value.attempt !== 1)
    return refuse(
      checked,
      "the run was re-run already",
      `attempt ${run.value.attempt}`,
    );
  const history = step(await forge.history());
  if (!history.ok) return history.result;
  if (history.value === null)
    return refuse(checked, "the release is no longer untagged");
  const detail = `head ${run.value.head}`;
  if (run.value.head !== history.value.head)
    return refuse(
      checked,
      input.release === undefined
        ? "the run's commit is not the pull request's head"
        : "the run's commit is not the releasing commit",
      detail,
    );
  const why = await passingWhy(input, run.value, history.value, forge);
  if (!why.ok) return why.result;
  if (why.value === null)
    return refuse(
      checked,
      "the failure reads as a regression: no failed job passed elsewhere and the log is not the infrastructure's",
      detail,
    );
  const result = await rerunOnce(checked, run.value, why.value, forge, nowMs);
  return result === "run" ? refuse(checked, ALREADY, detail) : result;
}

function endedFailed(run: WorkflowRunReading): boolean {
  return run.status === "completed" && FAILED.has(run.conclusion ?? "");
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
