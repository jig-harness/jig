/** The tick's side of a `rerun-checks` record: its forge reads and writes, and what the line shows of the outcome. */
import { isRecord } from "../../shared/guards.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { readRoomMs, type ApplyState } from "./actions/launch.ts";
import { commentOnPull } from "./forge.ts";
import {
  ghJson,
  ghText,
} from "../../skills/drive-pr/scripts/lib/default-branch.ts";
import { releaseRerunChecksNotice, rerunChecksNotice } from "./notices.ts";
import { readFailureOf } from "./read-failures.ts";
import { classed } from "./sources/base-heads.ts";
import type { pullRequestChecks } from "./steward-evidence-forge.ts";
import { takeStewardForgeReads } from "./steward-evidence.ts";
import { stewardRemitAllows } from "./steward-redrive.ts";
import {
  applyRerunChecks,
  type RerunForge,
  type RerunResult,
  type WorkflowRunReading,
} from "./steward-rerun.ts";
import { type KeptStewardRecord, refuseStewardRecord } from "./steward.ts";
import type { StewardRecord } from "../../shared/records/steward-record-shapes.ts";
import type { RepoObservation } from "./tick-observe.ts";
import { releaseRerunTarget } from "./steward-rerun-release.ts";
import { currentMs } from "../../shared/time.ts";
import { OWNER_WAIT, runOwnerEffect } from "./owner-effects.ts";

type RerunChecks = Extract<StewardRecord, { kind: "rerun-checks" }>;
type ReadCheckHistory = (
  pr: number,
) => ReturnType<typeof pullRequestChecks> | null;

const FAILED_JOB = new Set([
  "failure",
  "timed_out",
  "cancelled",
  "startup_failure",
]);

/** Every job conclusion the forge documents; another value means the reading is incomplete. */
const KNOWN_CONCLUSION = new Set([
  "success",
  "failure",
  "neutral",
  "cancelled",
  "skipped",
  "timed_out",
  "action_required",
  "startup_failure",
  "stale",
]);

/** The run and its latest attempt's failed jobs, from the two REST reads. */
export function workflowRunReading(
  run: unknown,
  jobs: unknown,
): Outcome<WorkflowRunReading, "unreadable"> {
  if (
    !isRecord(run) ||
    typeof run.id !== "number" ||
    typeof run.head_sha !== "string" ||
    typeof run.status !== "string" ||
    (run.conclusion !== null && typeof run.conclusion !== "string") ||
    typeof run.html_url !== "string" ||
    typeof run.run_attempt !== "number" ||
    !Number.isInteger(run.run_attempt) ||
    run.run_attempt < 1
  )
    return failed("unreadable", "the workflow run did not read");
  if (
    !isRecord(jobs) ||
    !Array.isArray(jobs.jobs) ||
    typeof jobs.total_count !== "number" ||
    jobs.total_count !== jobs.jobs.length ||
    !jobs.jobs.every(
      (job) =>
        isRecord(job) &&
        typeof job.name === "string" &&
        job.name !== "" &&
        (job.conclusion === null ||
          (typeof job.conclusion === "string" &&
            KNOWN_CONCLUSION.has(job.conclusion))),
    ) ||
    new Set(jobs.jobs.map((job) => (job as { name: string }).name)).size !==
      jobs.jobs.length
  )
    return failed("unreadable", "the workflow run's jobs did not read in full");
  return ok({
    id: run.id,
    head: run.head_sha,
    status: run.status,
    conclusion: run.conclusion,
    url: run.html_url,
    attempt: run.run_attempt,
    failedJobs: (
      jobs.jobs as Array<{ name: string; conclusion: string | null }>
    )
      .filter((job) => FAILED_JOB.has(job.conclusion ?? ""))
      .map((job) => job.name),
  });
}

function forgeOf(
  state: ApplyState,
  observation: RepoObservation,
  target: Pick<RerunForge, "history" | "comment" | "recheckRelease">,
): RerunForge {
  const slug = observation.opened.repo.slug;
  const path = observation.opened.repo.path;
  const permit = observation.opened.ownerPermit;
  const seconds = (most: number) => {
    const left = readRoomMs(state);
    return left === null ? most : Math.min(most, Math.floor(left / 1000));
  };
  const read = (args: string[]) =>
    ghJson(args, "the rerun-checks forge read", path, seconds(10), slug);
  return {
    async run(id) {
      if (seconds(10) < 1 || !takeStewardForgeReads(observation, 2))
        return null;
      const run = await read(["api", `repos/${slug}/actions/runs/${id}`]);
      if (!run.ok) return run;
      const jobs = await read([
        "api",
        `repos/${slug}/actions/runs/${id}/jobs?filter=latest&per_page=100`,
      ]);
      if (!jobs.ok) return jobs;
      return workflowRunReading(run.value, jobs.value);
    },
    ...target,
    async comment(body) {
      return (
        (await runOwnerEffect(permit, "steward", () => target.comment(body))) ??
        failed("refused", OWNER_WAIT)
      );
    },
    async log(id) {
      if (seconds(30) < 1 || !takeStewardForgeReads(observation, 1))
        return null;
      return ghText(
        ["run", "view", String(id), "--log-failed", "--repo", slug],
        seconds(30),
        slug,
      );
    },
    async rerun(id) {
      if (permit !== undefined && !(await permit("steward")))
        return failed("refused", OWNER_WAIT);
      const timeout = seconds(10);
      if (timeout < 1)
        return failed(
          "refused",
          "the tick ran out of time before requesting the rerun",
        );
      const asked = await ghText(
        [
          "api",
          "--method",
          "POST",
          `repos/${slug}/actions/runs/${id}/rerun-failed-jobs`,
        ],
        timeout,
        slug,
      );
      return asked.ok
        ? ok(undefined)
        : { ok: false, failure: { ...asked.failure, code: "refused" } };
    },
  };
}

/** What the line shows of a checked record's outcome; a re-run itself is recorded on the pull request and in the record's effect. */
function report(
  observation: RepoObservation,
  record: RerunChecks,
  result: RerunResult,
): void {
  const { opened } = observation;
  switch (result.kind) {
    case "wait":
      opened.report.unplaced.push({
        record: "forge",
        target: record.target,
        reason: result.reason,
        ...(result.failure === undefined || result.write === true
          ? {}
          : {
              readFailed: true as const,
              ...classed(readFailureOf(result.failure)),
            }),
      });
      return;
    case "refused":
      opened.report.unplaced.push({
        record: "forge",
        target: record.target,
        reason: `the rerun-checks record was refused: ${result.reason}`,
      });
      return;
    case "uncertain":
      opened.report.unplaced.push({
        record: "forge",
        target: record.target,
        reason: `Investigate: ${result.reason}; the steward will not re-run it again`,
      });
      return;
    case "rerun":
      if (!result.comment.ok)
        opened.report.unplaced.push({
          record: "forge",
          target: record.target,
          reason: `Investigate: the failed jobs of run ${record.run} were re-run, but the comment that records it could not be posted: ${result.comment.failure.reason}`,
        });
      return;
  }
}

/** Frame the proposal for a person where host or repository policy does not let the tick act on it. */
function frame(
  observation: RepoObservation,
  record: RerunChecks,
  pr: RepoObservation["drives"][number],
): void {
  observation.opened.report.actions.push({
    stage: "notify",
    cause: "needs-person",
    target: record.target,
    record: "forge",
    reason:
      "Host or repository policy leaves re-running a converged pull request's failed checks to a person.",
    evidence: {
      url: pr.url,
      run: record.run,
      stewardAsk: `Should the failed jobs of workflow run ${record.run} be re-run once?`,
      stewardAct: "Decide",
    },
    notice: rerunChecksNotice(observation.opened.repo.slug, pr, record.run),
  });
}

/** Check a kept `rerun-checks` record and re-run the run's failed jobs once when every guard holds. */
export async function applyRerunRecord(
  state: ApplyState,
  observation: RepoObservation,
  kept: KeptStewardRecord,
  record: RerunChecks,
  readHistory: ReadCheckHistory,
): Promise<void> {
  const allowed = stewardRemitAllows(
    "rerun-checks",
    state.machine.steward,
    observation.opened.values,
  );
  const input = {
    repo: observation.opened.repo.slug,
    record: kept.id,
    run: Number(record.run),
    allowed,
    ...(state.root === undefined ? {} : { root: state.root }),
  };
  if (record.target.startsWith("Release ")) {
    const tag = record.target.slice("Release ".length);
    const target = releaseRerunTarget(state, observation, kept.id, tag);
    if ("pending" in target) {
      observation.opened.report.unplaced.push({
        record: "forge",
        target: record.target,
        reason:
          "the release rerun proposal remains pending because the tracker could not be used this tick",
      });
      return;
    }
    if ("refused" in target) {
      refuseStewardRecord(
        kept.id,
        {
          reason: target.refused,
          facts: `run ${record.run}, ${record.target}`,
        },
        state.root,
      );
      return;
    }
    if (!allowed) {
      observation.opened.report.actions.push({
        stage: "notify",
        cause: "needs-person",
        record: "forge",
        target: record.target,
        reason:
          "Host or repository policy leaves re-running a release's failed checks to a person.",
        evidence: {
          item: target.item,
          run: record.run,
          stewardAsk: `Should the failed jobs of workflow run ${record.run} be re-run once?`,
          stewardAct: "Decide",
        },
        notice: releaseRerunChecksNotice(
          input.repo,
          record.target,
          target.item,
          record.run,
        ),
      });
      return;
    }
    const result = await applyRerunChecks(
      { ...input, release: tag },
      forgeOf(state, observation, target.forge),
      currentMs(),
    );
    report(observation, record, result);
    return;
  }
  const pr = observation.drives.find(
    (drive) => `PR #${drive.number}` === record.target,
  );
  const open = observation.forge.open.find((o) => o.number === pr?.number);
  if (open?.failingChecks === undefined && pr?.class === "done") {
    observation.opened.report.unplaced.push({
      record: "forge",
      target: record.target,
      reason:
        "the pull request's check state did not read this tick; the proposal waits for the next tick",
    });
    return;
  }
  if (
    pr === undefined ||
    pr.class !== "done" ||
    observation.held.has(pr.number) ||
    open?.failingChecks !== true
  ) {
    refuseStewardRecord(
      kept.id,
      {
        reason:
          "the pull request is no longer a converged, unheld drive whose checks fail",
        facts: `run ${record.run}, ${record.target}`,
      },
      state.root,
    );
    return;
  }
  const result = await applyRerunChecks(
    { ...input, pr: pr.number },
    forgeOf(state, observation, {
      history: async () => readHistory(pr.number),
      comment: (body) =>
        commentOnPull(
          input.repo,
          pr.number,
          body,
          Math.max(
            1,
            Math.min(10, Math.floor((readRoomMs(state) ?? 10_000) / 1000)),
          ),
        ),
    }),
    currentMs(),
  );
  if (result.kind === "framed") frame(observation, record, pr);
  else report(observation, record, result);
}
