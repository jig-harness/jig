/**
 * One repository's turn in a tick, in two parts. Its observe part, run
 * beside every other repository's: open the repository and observe it
 * (tick-observe.ts). Its act part, run in turn under the act lock: plan
 * wanted minus running (tick-plan.ts), give the records that ended their
 * outcome rows (tick-settle.ts), act with `--apply` (tick-apply.ts),
 * project the labels (tick-labels.ts), and report the shared records' reads
 * and writes (tick-shared.ts). Each phase hands the next what it read; the
 * report is filled as they go, and each phase's milliseconds are kept on it
 * (`phasesMs`). Applying ticks reconcile abandoned local ledgers before
 * planning; that reconciliation time is charged to apply.
 *
 * Each part is run inside the tick's boundary: what throws out of it is a
 * defect (`defectReport`), which stops this repository's turn only. The
 * report keeps what the phases before it did, launches included. Inside
 * `--apply`, each stage is a boundary of its own (`stageDefect`): a defect
 * in one stops that stage only, and the turn's other stages still run.
 */
import { repoEvidence } from "./repo-evidence.ts";
import { attempt } from "../../shared/outcome.ts";
import type { RepoLineInput } from "./line.ts";
import { failureText } from "../../shared/failure-text.ts";
import { linkPickupConditions } from "./tick-pickup-conditions.ts";
import { stateRoot } from "../receipts.ts";
import { defectOf, logDefect, logStageDefect } from "./defect.ts";
import { PhaseTimer } from "./phase-timer.ts";
import { machineRepository } from "./machine-config.ts";
import { actObserved } from "./tick-apply.ts";
import {
  allRecords,
  emptyReport,
  tickBound,
  type TickContext,
} from "./tick-context.ts";
import { projectObserved } from "./tick-labels.ts";
import { lineInputOf } from "./tick-line.ts";
import {
  areaRulesFromCatalog,
  type FileLineStat,
} from "./dashboard-work-evidence.ts";
import { finalParkLedgers } from "./final-park-ledgers.ts";
import {
  branchPattern,
  trackerConfigOf,
} from "../../skills/do-item/scripts/lib/dispatch-section.ts";
import {
  type OpenedRepo,
  observeRepo,
  openRepo,
  type RepoObservation,
} from "./tick-observe.ts";
import { openTracker } from "../../skills/do-item/scripts/lib/tracker/index.ts";
import { closedReleaseItems, reportedClosedReads } from "./release-closed.ts";
import { observeReleaseTags } from "./release-gates.ts";
import { rereadPendingArms } from "./arm-reread.ts";
import { releaseStationOn } from "./release-handoff.ts";
import {
  adoptReleaseHandoffs,
  releaseNeedActions,
  releaseNeeds,
  releasePolicyOf,
  tagPrefixOf,
} from "./release-needs.ts";
import { readFailureOf } from "./read-failures.ts";
import { resolveRepoIcon } from "../../shared/repo-icon.ts";
import { keptRedBases, redBases } from "./red-base.ts";
import { baseHeads } from "./sources/base-heads.ts";
import { planObserved } from "./tick-plan.ts";
import { logRepo } from "./tick-settle.ts";
import { sharedReport } from "./tick-shared.ts";
import { refreshConverged } from "./refresh-converged.ts";
import { recoverLedgers } from "./recover-ledgers.ts";
import type { ApplyStage, RepoPhase, RepoReport } from "./types.ts";

/** One repository's turn as it runs: its phases' clock, and its report once the repository opened. */
export interface RepoTurn {
  path: string;
  timer: PhaseTimer<RepoPhase>;
  report: RepoReport | null;
}

export function startTurn(path: string): RepoTurn {
  return { path, timer: new PhaseTimer(), report: null };
}

/** Changed files the tick's file observation read, with line counts left unknown (not observed). */
function prFilesOf(
  observation: RepoObservation,
): ReadonlyMap<number, readonly FileLineStat[]> | undefined {
  const evidence = observation.prFiles?.evidence;
  if (evidence === undefined) return undefined;
  const files = new Map<number, readonly FileLineStat[]>();
  for (const entry of evidence) {
    if (!("files" in entry) || !Array.isArray(entry.files)) continue;
    files.set(
      entry.pr,
      entry.files.map((file) => ({
        path: file,
        additions: null,
        deletions: null,
      })),
    );
  }
  return files.size === 0 ? undefined : files;
}

/** A repository's observe part done: what it read, for its act part; or the report that ends its turn. */
export type Observed =
  | { turn: RepoTurn; opened: OpenedRepo; observation: RepoObservation }
  | { report: RepoReport }
  | { busy: string };

/** What `claim` answers when the lock was waited for: another tick may have acted, so the open read is stale. */
export const REOPEN = Symbol("reopen");

/** How many times one turn opens again after a lock wait: each reopen can name a new slug. */
const MAX_REOPENS = 3;

/**
 * Open one repository; the report that refuses it when it does
 * not open. `claim` takes the repository's own lock once its slug is known
 * (waiting for it, if it must) and returns who holds it when another tick does: nothing is read then.
 * It answers `REOPEN` when a wait for the lock came between the open read and
 * the lock: the repository is then opened again from refreshed facts, its
 * target and configuration included, never planned from the earlier read.
 */
export async function openTurn(
  turn: RepoTurn,
  context: TickContext,
  claim: (
    slug: string,
  ) =>
    | string
    | null
    | typeof REOPEN
    | Promise<string | null | typeof REOPEN> = () => null,
): Promise<
  | { turn: RepoTurn; opened: OpenedRepo }
  | { report: RepoReport }
  | { busy: string }
> {
  const { path, timer } = turn;
  let opened = await timer.time("open", () => openRepo(path, context));
  if (!("repo" in opened)) return { report: timed(opened, timer) };
  let heldBy = await claim(opened.repo.slug);
  // A slug already reopened for is fresh under its lock; a new slug the refresh
  // names waits and reopens in its turn, within the bound.
  const refreshed = new Set<string>();
  for (
    let reopens = 0;
    heldBy === REOPEN && reopens < MAX_REOPENS;
    reopens += 1
  ) {
    refreshed.add(opened.repo.slug);
    context.reads.refreshRepository(path);
    opened = await timer.time("open", () => openRepo(path, context));
    if (!("repo" in opened)) return { report: timed(opened, timer) };
    heldBy = await claim(opened.repo.slug);
    if (heldBy === REOPEN && refreshed.has(opened.repo.slug)) heldBy = null;
  }
  // Out of reopens with the last read still stale: the turn waits for the next tick.
  if (heldBy === REOPEN)
    return {
      busy: "its repository lock was waited for again after the last reopen",
    };
  if (heldBy !== null) return { busy: heldBy };
  selectOwner(opened, path, context);
  turn.report = opened.report;
  const { owner, ownerPermit, reflection } = opened;
  context.reflections.push({
    slug: opened.repo.slug,
    path,
    reflection,
    owner,
    ...(ownerPermit === undefined ? {} : { ownerPermit }),
  });
  return { turn, opened };
}

function selectOwner(
  opened: OpenedRepo,
  path: string,
  context: TickContext,
): void {
  const proof = machineRepository(
    context.options.machine ?? null,
    path,
  )?.ownerReleaseProof;
  if (context.hub === undefined && proof !== undefined) {
    opened.owner = false;
    opened.ownerPermit = async () => false;
  } else if (context.hub !== undefined) {
    const slug = opened.repo.slug.toLowerCase();
    const local = opened.listed && opened.owner;
    opened.owner = context.hub.owner(slug, local, proof);
    opened.ownerPermit = context.hub.permitOwner(slug, local, proof);
  }
}

/** Read the pending follow-up arms again where a follow-up command runs, and note a read that failed. */
async function observeArmsSettled(
  { turn, opened }: { turn: RepoTurn; opened: OpenedRepo },
  observation: RepoObservation,
  context: TickContext,
): Promise<void> {
  const { forge } = observation;
  if (!forge.ok || opened.section.followupCommand === null) return;
  const settled = await turn.timer.time("forge", () =>
    rereadPendingArms(
      opened.repo,
      forge.merged,
      allRecords(context),
      context.nowMs,
      tickBound(context),
    ),
  );
  observation.armsSettled = settled.settled;
  if (settled.failure === null) return;
  const failure = readFailureOf(settled.failure);
  opened.report.records.push({
    record: "forge",
    source: `gh ${opened.repo.slug} release tags`,
    ok: false,
    detail: `The pending follow-up arms past dispatch.followup_within were not all read again, so those that needed the failed read go to a person as their passes read them: ${settled.failure.reason}`,
    ...(failure === undefined ? {} : { failure }),
  });
}

async function observePickupBase(
  observation: RepoObservation,
  context: TickContext,
  timer: RepoTurn["timer"],
  bound: ReturnType<typeof tickBound>,
): Promise<void> {
  const { opened } = observation;
  const { repo, section, values } = opened;
  if (!opened.stages.has("pickup")) return;
  if (
    redBases(repo.slug, allRecords(context), section).length === 0 &&
    (keptRedBases(repo.slug)?.clusters.length ?? 0) === 0
  )
    return;
  const configured = (
    values.repository as { base_branch?: unknown } | undefined
  )?.base_branch;
  const branch =
    typeof configured === "string" ? configured : repo.defaultBranch;
  if (branch === repo.defaultBranch && repo.defaultHead !== undefined) {
    observation.pickupBaseHead = repo.defaultHead;
    return;
  }
  const readHead =
    context.reads.baseHead?.(repo.slug, repo.path) ??
    baseHeads(repo.slug, (read) => context.reads.pool.run(read), bound);
  const head = await timer.time("forge", () => readHead(branch));
  if ("oid" in head) {
    observation.pickupBaseHead = head.oid;
    return;
  }
  opened.report.unplaced.push({
    target: "base branch",
    record: "forge",
    reason: `the head of ${branch} could not be checked for red-base recovery: ${head.unreadable}`,
    readFailed: true,
    ...(head.failure === undefined ? {} : { failure: head.failure }),
  });
}

/** What the line's evidence reads of this repository. A defect there costs the line its evidence, never the repository's turn. */
function observedEvidence(
  { repo, report }: OpenedRepo,
  { forge, tracked, prFiles, overlap }: RepoObservation,
): { evidence?: NonNullable<RepoLineInput["evidence"]> } {
  const made = attempt("defect", "the line's evidence", () =>
    repoEvidence({
      slug: repo.slug,
      open: forge.open,
      openUnread: forge.openReadable
        ? undefined
        : (report.records.find((r) => r.record === "forge" && !r.ok)?.detail ??
          "the open pull requests were not listed"),
      prFiles,
      overlap,
      pickups: tracked.pickups,
      claimed: tracked.claimed,
    }),
  );
  if (made.ok) return { evidence: made.value };
  const { cause } = made.failure;
  const defect = {
    ...defectOf("observe", cause),
    reason: `what the line's evidence reads of this repository was not gathered, so the line keeps what the tick before held of its work: ${failureText(cause)}`,
  };
  report.stageDefects = [...(report.stageDefects ?? []), defect];
  logDefect(`${repo.slug}'s evidence for the line`, defect, cause);
  return {};
}

/** Derive one repository's work after the tick has gathered its tracker scopes. */
export async function observeOpenedTurn(
  prepared: { turn: RepoTurn; opened: OpenedRepo },
  context: TickContext,
): Promise<Observed> {
  const { turn, opened } = prepared;
  const { path, timer } = turn;
  const bound = tickBound(context);
  const observation = await observeRepo(
    opened,
    {
      options: context.options,
      runtime: context.runtime,
      nowMs: context.nowMs,
      records: allRecords(context),
      ...(context.drivers === undefined ? {} : { drivers: context.drivers }),
      reads: context.reads,
      world: context.world,
      ...(bound === undefined ? {} : { bound }),
    },
    timer,
  );
  const { forge, tracked, sessions } = observation;
  const finalParks =
    opened.owner && forge.ok
      ? await timer.time("forge", () =>
          finalParkLedgers(
            opened.repo.slug,
            forge.open,
            forge.login,
            context.reads.comments,
            opened.report,
            bound,
          ),
        )
      : [];

  await observePickupBase(observation, context, timer, bound);

  await observeArmsSettled(prepared, observation, context);
  if (releaseStationOn(opened)) {
    const tags = await timer.time("forge", () =>
      observeReleaseTags(
        opened.repo,
        context.nowMs,
        bound,
        context.reads.clone,
        {
          tagPrefix: tagPrefixOf(opened.values),
          closed: reportedClosedReads(
            closedReleaseItems(
              () =>
                tracked.tracker ??
                opened.tracker ??
                openTracker(
                  trackerConfigOf(opened.values, opened.repo.slug),
                  opened.repo.path,
                  bound?.signal,
                ),
            ),
            opened.report,
            opened.repo.slug,
          ),
        },
      ),
    );
    if (!tags.ok) {
      const failure = readFailureOf(tags.failure);
      opened.report.records.push({
        record: "forge",
        source: `gh ${opened.repo.slug} release tags`,
        ok: false,
        detail: `Keeping the previous release tag reading: ${tags.failure.reason}`,
        ...(failure === undefined ? {} : { failure }),
      });
    }
  }
  // Observations belong to the tick even when a later phase fails.
  const icon = resolveRepoIcon(opened.repo.path, opened.values);
  const areaRules =
    observation.overlap?.catalog == null
      ? undefined
      : areaRulesFromCatalog(observation.overlap.catalog);
  const prFiles = prFilesOf(observation);
  context.lineInputs.set(path, {
    ...lineInputOf(observation.drives, forge, tracked, sessions, {
      slug: opened.repo.slug,
      branchPattern: branchPattern(opened.values),
    }),
    ...(icon === undefined ? {} : { icon }),
    ...(areaRules === undefined ? {} : { areaRules }),
    ...(prFiles === undefined ? {} : { prFiles }),
    finalParks,
    ...observedEvidence(opened, observation),
  });
  return { turn, opened, observation };
}

/** Plan, log, act on and label one observed repository, under the act lock; its report. */
export async function actTurn(
  observed: Extract<Observed, { turn: RepoTurn }>,
  context: TickContext,
): Promise<RepoReport> {
  const { turn, opened, observation } = observed;
  const { timer } = turn;
  const { report } = opened;
  if (context.apply !== null)
    await timer.time("apply", () => recoverLedgers(context, observation));
  await timer.time("apply", () => refreshConverged(context, observation));
  await timer.time("plan", () => planObserved(context, observation));
  if (releaseStationOn(opened))
    await timer.time("plan", () => {
      // The release needs are part of the plan: until they are on the report, its needs are partial.
      const planned = report.planned;
      delete report.planned;
      adoptReleaseHandoffs(opened.repo.slug, observation.forge.merged);
      report.actions.push(
        ...releaseNeedActions(
          releaseNeeds(opened.repo.slug),
          tagPrefixOf(opened.values),
          releasePolicyOf(opened.values),
        ),
      );
      if (planned === true) report.planned = true;
    });
  await timer.time("log", () =>
    logRepo(context, opened.repo.slug, report, observation.drives),
  );
  // The labels are projected before the notices go out, so a failure alert is judged against the rows the projection leaves.
  const { tracker, conditionalBlockers } = observation.tracked;
  if (
    context.apply !== null &&
    opened.owner &&
    opened.stages.has("pickup") &&
    tracker !== null &&
    conditionalBlockers !== undefined &&
    conditionalBlockers.length > 0
  )
    await timer.time("apply", () =>
      linkPickupConditions(
        conditionalBlockers,
        {
          tracker,
          slug: opened.repo.slug,
          root: stateRoot(),
          bound: tickBound(context),
          ...(opened.ownerPermit === undefined
            ? {}
            : { ownerPermit: opened.ownerPermit }),
        },
        report,
      ),
    );
  const project = () =>
    timer.time("labels", () => projectObserved(context, observation));
  const close = async () => {
    if (context.apply === null) await project();
    await timer.time("shared", () => closeShared(context, observation));
    timed(report, timer);
  };
  if (context.apply === null) {
    await timer.time("apply", () => Promise.resolve());
    await close();
  } else {
    // The launches run after every repository is gathered; a defect in one stage stops that stage only.
    // Work that times its own phases (the close) runs with `inApply` false, so apply is not charged for it.
    const guard = async (
      stage: ApplyStage,
      run: () => Promise<void>,
      inApply = true,
    ) => {
      try {
        await (inApply ? timer.time("apply", run) : run());
      } catch (error) {
        stageDefect(turn, report, stage, error);
      } finally {
        // The timer adds a turn's time when the turn returns, so the receipt's copy is taken after it.
        timed(report, timer);
      }
    };
    await timer.time("apply", () =>
      actObserved(context, observation, { guard, project, after: close }),
    );
  }
  return timed(report, timer);
}

/** The shared records' report, and what the line and the tick's close read of this repository. */
function closeShared(context: TickContext, observation: RepoObservation): void {
  const { forge } = observation;
  const report = observation.opened.report;
  report.shared = sharedReport(
    observation.shared,
    observation.ctx,
    observation.claims,
    forge,
  );
  // The budget is the host's: read once, as the tick started.
  if (forge.ok) context.reads.budgets.push(report.shared);
}

/** A turn's phases in the order they start, which the report keeps whatever order overlapping phases end in. */
const REPO_PHASES: readonly RepoPhase[] = [
  "open",
  "tracker",
  "forge",
  "claims",
  "runtime",
  "observe",
  "plan",
  "log",
  "apply",
  "labels",
  "shared",
];

function timed(report: RepoReport, timer: PhaseTimer<RepoPhase>): RepoReport {
  report.phasesMs = Object.fromEntries(
    REPO_PHASES.filter((p) => timer.ms[p] !== undefined).map((p) => [
      p,
      timer.ms[p],
    ]),
  );
  return report;
}

/**
 * A defect one stage of `--apply` threw, which stops that stage only: on the
 * report beside any other stage's, in the outcome log, and on the error
 * output with its stack. The turn's other stages run as if it had not.
 */
function stageDefect(
  turn: RepoTurn,
  report: RepoReport,
  stage: ApplyStage,
  error: unknown,
): void {
  const defect = {
    ...defectOf(turn.timer.caught() ?? "apply", error, stage),
    stage,
  };
  report.stageDefects = [...(report.stageDefects ?? []), defect];
  logDefect(
    `the ${stage} stage of ${report.slug ?? turn.path}'s turn`,
    defect,
    error,
  );
  logStageDefect(report.slug ?? turn.path, defect);
}

/**
 * The report of a turn a defect stopped: what its earlier phases put on it,
 * refused with the defect; its stack goes to the error output only.
 */
export function defectReport(turn: RepoTurn, error: unknown): RepoReport {
  const defect = defectOf(turn.timer.current ?? "open", error);
  const report = turn.report ?? emptyReport(turn.path, "");
  report.refused = `a defect stopped this repository's turn, and nothing after it was done this tick: ${defect.reason}`;
  report.defect = defect;
  logDefect(`${report.slug ?? turn.path}'s turn`, defect, error);
  return timed(report, turn.timer);
}
