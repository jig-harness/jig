/**
 * Whether a workflow run a follow-up arm waits for will settle by itself.
 *
 * A deploy arm records `pending` while its run has not finished, and the
 * dispatcher waits on it. That is right for a run that is starting or going.
 * It is wrong for a run that cannot start: when the workflow's concurrency
 * group is held, each new run sits waiting with no jobs and cancels the one
 * before it, so the run waited for never starts, and the wait only ends when
 * a person is told. `deploy-run` tells the two apart:
 *
 * - `finished`: the run completed, with its conclusion;
 * - `moving`: the run has not finished and nothing says it cannot start: it
 *   has jobs, no holder of its queue is found, the blockage is younger than
 *   the bound, or a run since the holder started ended in something other
 *   than cancelled;
 * - `stuck`: the run has not finished and has no jobs, an older run of its
 *   workflow still holds its queue (the holder), every run that finished
 *   since the holder started ended cancelled, and the first run seen waiting
 *   on the holder was created at least the bound ago. The deploy is a
 *   person's to unblock, and the reading names the holder.
 *
 * The age is the blockage's, from the first run that waited on the holder,
 * not the waited-for run's own: a new merge replaces the pending run and
 * would otherwise keep the age young for as long as the queue is held. A
 * holder that is only slow looks the same as one that hangs, so the reading
 * names it for the person to judge.
 *
 * A candidate holder is found from the workflow's runs, then verified against
 * GitHub's concurrency-group membership and documented `ahead_of_run`
 * ordering. Branch and status alone never prove that two runs share a queue.
 * The age counts each run from its current attempt, and never from before the
 * holder's.
 *
 * A holder can be older than the newest runs read: a run waiting on an
 * approval holds the queue for days while every run after it is cancelled.
 * When the newest runs show no holder of a run with no jobs and are not all
 * the workflow has, the branch's running and waiting runs are read, one page
 * each. A holder found that way is older than every run the newest page
 * shows, so the runs finished since it started are counted, not listed: the
 * forge's count of those cancelled, then of those completed, must agree,
 * and a count at the forge's search bound cannot be trusted. The age is then
 * the oldest waiting run seen, which never overstates it.
 *
 * A run whose creation or start time is not a readable instant is not a run:
 * the queue cannot be placed in time, so the reading is unreadable.
 *
 * It reads from the forge, one request each: the run, its jobs (one per
 * page, for the count) and its workflow's newest runs; a finished run needs
 * only the first. Looking for an older holder adds two pages of its branch's
 * runs, and finding one adds two counts (one run per page), so a reading
 * takes at most seven requests.
 */
import { isRecord } from "../../../../../../plugin/shared/guards.ts";
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../../plugin/shared/outcome.ts";
import { parseMs } from "../../../../../../plugin/shared/time.ts";

/** How long a run with no jobs waits before it counts as unable to start, by default. */
export const STUCK_AFTER_MS = 30 * 60_000;

/** The newest runs of the workflow read for its predecessors. */
const RUNS_PAGE = 20;

/** The statuses of a run that holds its concurrency group: running, or waiting on its environment's approval. */
const HOLDING: readonly string[] = ["in_progress", "waiting"];

/**
 * The most runs the forge counts for a filtered listing: a count at this
 * bound may be the bound rather than the runs, so it proves nothing.
 */
const COUNT_BOUND = 1000;

/** One workflow run as the forge describes it. */
export interface RunFacts {
  id: number;
  url: string;
  status: string;
  conclusion: string | null;
  createdAt: string;
  /** When the run's current attempt started; a rerun starts later than `createdAt`. */
  startedAt: string;
  workflowId: number;
  /** The branch the run was made for; `null` when the forge names none. */
  branch: string | null;
}

export type DeployState = "finished" | "moving" | "stuck";

/** The runs of the holder's branch the forge counts as finished since the holder started. */
export interface FinishedSince {
  completed: number;
  cancelled: number;
}

export interface DeployReading {
  state: DeployState;
  run: RunFacts;
  /** How many jobs the run has. */
  jobs: number;
  /** The run still holding the workflow's queue, when one is found. */
  holder: RunFacts | null;
  /** The conclusions of the runs read that finished since the holder started, newest first. */
  before: string[];
  /** The forge's counts of the runs finished since a holder older than the newest runs read started; `null` when not counted. */
  finishedSince: FinishedSince | null;
  /** Why it reads as it does, in words. */
  reason: string;
}

/** A run object of the forge's REST answer; `null` when it is not one. */
function runOf(value: unknown): RunFacts | null {
  if (!isRecord(value)) return null;
  const {
    id,
    html_url,
    status,
    conclusion,
    created_at,
    run_started_at,
    workflow_id,
    head_branch,
  } = value;
  if (
    typeof id !== "number" ||
    typeof html_url !== "string" ||
    typeof status !== "string" ||
    typeof created_at !== "string" ||
    typeof workflow_id !== "number"
  )
    return null;
  // A run whose position in time cannot be read cannot be placed in the
  // queue, so it is not a run: the queue is then unreadable, never judged.
  if (
    !Number.isFinite(parseMs(created_at)) ||
    (run_started_at !== undefined &&
      run_started_at !== null &&
      (typeof run_started_at !== "string" ||
        !Number.isFinite(parseMs(run_started_at))))
  )
    return null;
  return {
    id,
    url: html_url,
    status,
    conclusion: typeof conclusion === "string" ? conclusion : null,
    createdAt: created_at,
    startedAt: typeof run_started_at === "string" ? run_started_at : created_at,
    workflowId: workflow_id,
    branch: typeof head_branch === "string" ? head_branch : null,
  };
}

/** The words for a span of milliseconds, in whole minutes. */
function minutes(ms: number): string {
  return `${Math.floor(ms / 60_000)}m`;
}

/**
 * The oldest run before `run` that holds a queue for the same branch: running,
 * or waiting on its environment's approval. The forge does not name a run's
 * concurrency group, and a workflow may key it on the branch, so only a run
 * for the same branch is evidence that it shares the queue. A holding run of
 * another branch is returned apart, as `elsewhere`: it may hold the queue (a
 * group on a constant) or not, and the reading names it without judging it
 * stuck.
 */
function holderOf(
  run: RunFacts,
  runs: readonly RunFacts[],
): { holder: RunFacts | null; elsewhere: RunFacts | null } {
  const running = runs
    .filter((r) => r.id < run.id && HOLDING.includes(r.status))
    .sort((a, b) => a.id - b.id);
  return {
    holder:
      run.branch === null
        ? null
        : (running.find((r) => r.branch === run.branch) ?? null),
    elsewhere:
      running.find((r) => r.branch === null || r.branch !== run.branch) ?? null,
  };
}

/** The runs of `run`'s branch made after `holder` and started since it did. */
function sinceHolder(
  run: RunFacts,
  holder: RunFacts | null,
  runs: readonly RunFacts[],
): RunFacts[] {
  if (holder === null) return [];
  return runs.filter(
    (r) =>
      r.id > holder.id &&
      r.branch === run.branch &&
      parseMs(r.startedAt) >= parseMs(holder.startedAt),
  );
}

/** Why a run since `holder` started shows the queue is not held; `null` when none does. */
function finishedOtherwise(
  run: RunFacts,
  holder: RunFacts,
  before: readonly string[],
  finishedSince: FinishedSince | null,
): string | null {
  if (before.some((c) => c !== "cancelled"))
    return `the run is ${run.status} with no jobs, but a run since ${holder.url} started ended other than cancelled (${before.join(", ")})`;
  if (finishedSince === null) return null;
  const { completed, cancelled } = finishedSince;
  if (completed >= COUNT_BOUND)
    return `the run is ${run.status} with no jobs behind ${holder.url}, but too many runs finished since it started (${completed}) for the forge's count to show whether all were cancelled`;
  if (completed !== cancelled)
    return `the run is ${run.status} with no jobs, but of the ${completed} run(s) that finished since ${holder.url} started, ${completed - cancelled} ended other than cancelled`;
  return null;
}

/** How a run reads at `nowMs`, from the run, its job count and its workflow's runs. */
export function classifyRun(
  run: RunFacts,
  jobs: number,
  runs: readonly RunFacts[],
  nowMs: number,
  stuckAfterMs: number = STUCK_AFTER_MS,
  finishedSince: FinishedSince | null = null,
): DeployReading {
  const { holder, elsewhere } = holderOf(run, runs);
  const since = sinceHolder(run, holder, runs);
  const before = since
    .filter((r) => r.id < run.id && r.status === "completed")
    .sort((a, b) => b.id - a.id)
    .map((r) => r.conclusion ?? "none");
  const read = (state: DeployState, reason: string): DeployReading => ({
    state,
    run,
    jobs,
    holder,
    before,
    finishedSince,
    reason,
  });
  if (run.status === "completed")
    return read("finished", `the run completed: ${run.conclusion ?? "none"}`);
  if (jobs > 0)
    return read("moving", `the run is ${run.status} with ${jobs} job(s)`);
  if (holder === null)
    return read(
      "moving",
      elsewhere === null
        ? `the run is ${run.status} with no jobs, and no running or waiting run of its workflow holds its queue`
        : `the run is ${run.status} with no jobs; ${elsewhere.url} (branch ${elsewhere.branch ?? "unnamed"}) is ${elsewhere.status}, and whether it holds this run's queue depends on the workflow's concurrency group, which is not read, so it is not judged stuck`,
    );
  const otherwise = finishedOtherwise(run, holder, before, finishedSince);
  if (otherwise !== null) return read("moving", otherwise);
  // A run's id keeps its creation order across reruns, so each run counts from
  // its current attempt, and nothing counts from before the holder's own.
  const first = Math.max(
    parseMs(holder.startedAt),
    Math.min(parseMs(run.startedAt), ...since.map((r) => parseMs(r.startedAt))),
  );
  const age = nowMs - first;
  if (!Number.isFinite(age) || age < stuckAfterMs)
    return read(
      "moving",
      `the run is ${run.status} with no jobs, held by ${holder.url} for ${Number.isFinite(age) ? minutes(age) : "an unreadable time"}, under the ${minutes(stuckAfterMs)} bound`,
    );
  return read(
    "stuck",
    `the run is ${run.status} with no jobs, and its queue has waited on ${holder.url} (${holder.status}) for ${minutes(age)}, past the ${minutes(stuckAfterMs)} bound, with ${finishedSince?.cancelled ?? before.length} cancelled run(s) in between: its workflow's concurrency group is held, so it cannot start unless that run ends`,
  );
}

/** One forge read: the parsed JSON of `gh api <path>`, or why it could not be read. */
type ForgeFailure = "unreadable" | "rate-limited" | "not-in-group";

export type ForgeRead = (
  path: string,
) => Promise<Outcome<unknown, ForgeFailure>>;

/** Read run `id` of the current repository and how it reads at `nowMs`. */
export async function readDeployRun(
  id: number,
  read: ForgeRead,
  nowMs: number,
  stuckAfterMs: number = STUCK_AFTER_MS,
): Promise<Outcome<DeployReading, ForgeFailure>> {
  const base = "repos/{owner}/{repo}/actions";
  const runRead = await read(`${base}/runs/${id}`);
  if (!runRead.ok) return runRead;
  const run = runOf(runRead.value);
  if (run === null)
    return failed(
      "unreadable",
      `the forge's answer for run ${id} is not a run`,
    );
  // A finished run's verdict is already known; the queue reads cannot change it.
  if (run.status === "completed")
    return ok(classifyRun(run, 0, [], nowMs, stuckAfterMs));
  const jobsRead = await read(`${base}/runs/${id}/jobs?per_page=1`);
  if (!jobsRead.ok) return jobsRead;
  const jobs = isRecord(jobsRead.value) ? jobsRead.value.total_count : null;
  if (typeof jobs !== "number")
    return failed(
      "unreadable",
      `the forge's answer for run ${id}'s jobs carries no count`,
    );
  const runsRead = await read(
    `${base}/workflows/${run.workflowId}/runs?per_page=${RUNS_PAGE}`,
  );
  if (!runsRead.ok) return runsRead;
  const listed = isRecord(runsRead.value) ? runsRead.value.workflow_runs : null;
  const newest = runsOfList(listed, run.workflowId);
  if (!newest.ok) return newest;
  const parsed = newest.value;
  const shown = classifyRun(run, jobs, parsed, nowMs, stuckAfterMs);
  // Only a run with no jobs, a named branch and no holder in view, of a
  // workflow with runs older than the page, can have a holder out of view.
  if (
    jobs > 0 ||
    run.branch === null ||
    shown.holder !== null ||
    parsed.length < RUNS_PAGE
  )
    return confirmStuck(run, shown, read);
  const older = await readHolding(run, read);
  if (!older.ok) return older;
  const runs = [
    ...parsed,
    ...older.value.filter((r) => !parsed.some((p) => p.id === r.id)),
  ];
  const found = classifyRun(run, jobs, runs, nowMs, stuckAfterMs);
  // A run in view that ended otherwise already says the queue is not held.
  if (found.holder === null || found.before.some((c) => c !== "cancelled"))
    return confirmStuck(run, found, read);
  const counted = await countFinishedSince(run, found.holder, read);
  if (!counted.ok) return counted;
  return confirmStuck(
    run,
    classifyRun(run, jobs, runs, nowMs, stuckAfterMs, counted.value),
    read,
  );
}

/**
 * A branch and a workflow are not a concurrency group. GitHub now exposes a
 * run's actual groups and, for each one, the items ahead of the target run;
 * require that evidence before telling a person that a deploy is held. A forge
 * that cannot provide it is deliberately inconclusive rather than a false alarm.
 */
async function confirmStuck(
  run: RunFacts,
  reading: DeployReading,
  read: ForgeRead,
): Promise<Outcome<DeployReading, ForgeFailure>> {
  if (reading.state !== "stuck" || reading.holder === null) return ok(reading);
  const groups = await read(
    `repos/{owner}/{repo}/actions/runs/${run.id}/concurrency_groups?per_page=100`,
  );
  if (!groups.ok) return groups;
  const names = groupNames(groups.value);
  if (!names.ok) return names;
  for (const name of names.value) {
    const group = await read(
      `repos/{owner}/{repo}/actions/concurrency_groups/${encodeURIComponent(name)}?ahead_of_run=${run.id}`,
    );
    // A run's configured list includes inactive and job-level groups. The
    // repository endpoint returns 404 for the former and 422 when this run
    // has no workflow-level membership; neither disproves a later group.
    if (!group.ok) {
      if (group.failure.code === "not-in-group") continue;
      return group;
    }
    const shares = sharesConcurrencyGroup(
      group.value,
      run.id,
      reading.holder.id,
    );
    if (!shares.ok) return shares;
    if (shares.value) return ok(reading);
  }
  return ok({
    ...reading,
    state: "moving",
    reason: `the run is ${run.status} with no jobs, but GitHub's concurrency-group membership does not show ${reading.holder.url} ahead of it, so the queue is not judged stuck`,
  });
}

/** The complete, bounded set of group names configured for a run. */
function groupNames(value: unknown): Outcome<string[], "unreadable"> {
  if (!isRecord(value) || !Array.isArray(value.concurrency_groups))
    return failed(
      "unreadable",
      "the forge's concurrency-group listing is malformed",
    );
  const { concurrency_groups: groups, total_count: total } = value;
  if (typeof total !== "number" || total < 0 || total !== groups.length)
    return failed(
      "unreadable",
      "the forge's concurrency-group listing is incomplete, so the queue cannot be judged",
    );
  const names = groups.map((group) =>
    isRecord(group) && typeof group.group_name === "string"
      ? group.group_name
      : null,
  );
  if (names.some((name) => name === null))
    return failed(
      "unreadable",
      "the forge's concurrency-group listing names an invalid group",
    );
  return ok(names.filter((name): name is string => name !== null));
}

/** Whether the candidate is ahead of the run in one workflow-level group. */
function sharesConcurrencyGroup(
  value: unknown,
  runId: number,
  holderId: number,
): Outcome<boolean, "unreadable"> {
  if (!isRecord(value) || !Array.isArray(value.group_members))
    return failed(
      "unreadable",
      "the forge's concurrency-group members are malformed",
    );
  const members = value.group_members.filter(isRecord);
  if (
    members.length !== value.group_members.length ||
    members.some(
      (member) =>
        typeof member.run_id !== "number" || typeof member.status !== "string",
    )
  )
    return failed(
      "unreadable",
      "the forge's concurrency-group members are malformed",
    );
  // `ahead_of_run` returns items ahead of the workflow run, then that run as
  // the final item. The documented response has no position field.
  const target = members.at(-1);
  if (target?.run_id !== runId || target.job_id !== undefined) return ok(false);
  return ok(
    members
      .slice(0, -1)
      .some(
        (member) =>
          member.run_id === holderId &&
          member.job_id === undefined &&
          HOLDING.includes(member.status as string),
      ),
  );
}

/** The runs of a workflow's listing, or why they cannot be judged. */
function runsOfList(
  listed: unknown,
  workflowId: number,
): Outcome<RunFacts[], "unreadable"> {
  if (!Array.isArray(listed))
    return failed(
      "unreadable",
      `the forge's answer for workflow ${workflowId}'s runs is not a list`,
    );
  const runs = listed.map(runOf);
  const parsed = runs.filter((r) => r !== null);
  if (parsed.length !== runs.length)
    return failed(
      "unreadable",
      `${runs.length - parsed.length} of workflow ${workflowId}'s runs are not runs, so its queue cannot be judged`,
    );
  return ok(parsed);
}

/** The listing of `run`'s workflow for its branch, filtered by `query`. */
function branchRuns(run: RunFacts, query: string): string {
  return `repos/{owner}/{repo}/actions/workflows/${run.workflowId}/runs?branch=${encodeURIComponent(run.branch ?? "")}&${query}`;
}

/** The running and waiting runs of `run`'s branch, one page of each. */
async function readHolding(
  run: RunFacts,
  read: ForgeRead,
): Promise<Outcome<RunFacts[], ForgeFailure>> {
  const found: RunFacts[] = [];
  for (const status of HOLDING) {
    const page = await read(
      branchRuns(run, `status=${status}&per_page=${RUNS_PAGE}`),
    );
    if (!page.ok) return page;
    const listed = isRecord(page.value) ? page.value.workflow_runs : null;
    const runs = runsOfList(listed, run.workflowId);
    if (!runs.ok) return runs;
    found.push(...runs.value);
  }
  return ok(found);
}

/**
 * The forge's counts of `run`'s branch runs finished since `holder` started.
 * The forge filters on creation, so these are the runs created after the
 * holder's current attempt started: strictly after, so the holder itself is
 * never counted. A run created before a rerun of the holder and started after
 * it is seen in the newest runs but not counted here.
 */
async function countFinishedSince(
  run: RunFacts,
  holder: RunFacts,
  read: ForgeRead,
): Promise<Outcome<FinishedSince, ForgeFailure>> {
  const since = encodeURIComponent(`>${holder.startedAt}`);
  const count = async (
    status: string,
  ): Promise<Outcome<number, ForgeFailure>> => {
    const page = await read(
      branchRuns(run, `status=${status}&created=${since}&per_page=1`),
    );
    if (!page.ok) return page;
    const total = isRecord(page.value) ? page.value.total_count : null;
    return typeof total === "number"
      ? ok(total)
      : failed(
          "unreadable",
          `the forge's count of workflow ${run.workflowId}'s ${status} runs is not a number`,
        );
  };
  // Cancelled first: the completed runs include the cancelled ones and both
  // counts only grow, so a run that finishes between the two reads, however
  // it ends, leaves completed above cancelled, which reads moving, never stuck.
  const cancelled = await count("cancelled");
  if (!cancelled.ok) return cancelled;
  const completed = await count("completed");
  if (!completed.ok) return completed;
  return ok({ completed: completed.value, cancelled: cancelled.value });
}
