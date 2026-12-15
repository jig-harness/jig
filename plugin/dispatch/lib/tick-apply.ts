/**
 * The act phase of one repository's turn, with `--apply` only: this host's
 * own launch claims whose records ended get their end, then the launch
 * stages the machine file enables for the repository run in this tick's
 * rotated order (actions/drive.ts, actions/pickup.ts, actions/followup.ts),
 * then the stalled pickups' moves to `pr_open` (actions/pr-open-moves.ts),
 * then its nudges (actions/steer.ts) and its notifications
 * (actions/notify.ts), then the close. Each launch reads its target again
 * just before it starts. Each stage runs inside its own defect boundary
 * (`StageGuard`), so a defect in one leaves the others' launches standing.
 * The apply state these change as they go, the slot table, the records,
 * the deadline and the preflight's answers (preflight.ts), is built here
 * once per tick.
 */
import { applyDelegatedMerge } from "./tick-merge.ts";
import { type TierReader, tierReader } from "./pickup-tier.ts";
import { standingHostNoticeKeys } from "./failure-notices.ts";
import { serialUndecided } from "./serial-pickups.ts";
import type { Contention } from "./contention.ts";
import { passTimeoutSeconds } from "../../skills/drive-pr/scripts/lib/driver/settings.ts";
import { hostCodexOptIn, lastAccount, slotTable } from "./accounts.ts";
import { readRotationCursors } from "./account-cursor.ts";
import { stateDb } from "./state.ts";
import { driversOf, type HostDrivers } from "./host-drivers.ts";
import {
  type ApplyState,
  applyDrives,
  type FreshDrive,
} from "./actions/drive.ts";
import { applyFollowups } from "./actions/followup.ts";
import { withToolFailureRearm } from "./drive-report-need.ts";
import type { CloseTabs } from "./followup-run-tabs.ts";
import { applyNotices } from "./actions/notify.ts";
import { noticeOutlets } from "./notify-config.ts";
import { retireRearmRequests } from "./actions/retire-rearm.ts";
import { releaseRedBaseReservations } from "./actions/red-base-pending.ts";
import { applyPickups, type PickupContext } from "./actions/pickup.ts";
import { planOverlap } from "./overlap-plan.ts";
import { newPreflight, trackerTargetOf } from "./preflight.ts";
import { applyPrOpenMoves } from "./actions/pr-open-moves.ts";
import { timeLeftMs } from "./actions/launch.ts";
import { applySteward } from "./actions/steward.ts";
import { applyStewardRecords } from "./steward-apply.ts";
import { stewardRedriveAllowed } from "./steward-redrive.ts";
import { applySteers, retireSteers } from "./actions/steer.ts";
import {
  type Adoption,
  adoptionOf,
  assignedToServed,
  ownAuthors,
  trustedBot,
} from "./adopt.ts";
import { type LaunchGroup, launchStageOrder } from "./apply-order.ts";
import { readOutcomes } from "./followup-outcomes.ts";
import { holderActions } from "./holder-notices.ts";
import { isAutomation } from "./automation.ts";
import {
  type ListedPr,
  openPullRequests,
  openPullRequest,
  pullRequestLabels,
  unresolvedThreadCount,
} from "./forge.ts";
import { workLinks } from "./work-links.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import {
  carriesSet,
  commandLabel,
  hasCommand,
  type LabelConfig,
} from "./labels.ts";
import { nextTickIndex, stateRoot } from "../receipts.ts";
import { pickupArms, pickupAsked, type PickupArms } from "./pickup-arms.ts";
import type { ReadRecord } from "./launches.ts";
import type {
  JoinTargets,
  SessionRuntime,
  SessionsReport,
} from "./runtime/port.ts";
import { launchClaimer, type SharedContext } from "./shared-launches.ts";
import { readDrives } from "./sources/ledgers.ts";
import { type ForgeRead, readsHeadRepository } from "./tick-forge.ts";
import {
  allRecords,
  bookOf,
  rerunBound,
  tickBound,
  type TickContext,
  type TickOptions,
} from "./tick-context.ts";
import { readSessions, type RepoObservation } from "./tick-observe.ts";
import type { Tracked } from "./tick-tracker.ts";
import { afterWait } from "./tick-plan.ts";
import { aboutTargets } from "./line.ts";
import { endOwnClaims } from "./tick-shared.ts";
import { stationContextOf } from "./line-station.ts";
import { releaseStationOn, settleReleaseHandoff } from "./release-handoff.ts";
import { settleStationAnswers } from "./station-answers.ts";
import { stationPorts } from "./station-ports.ts";
import { readTerminalWaivers, waivedFor } from "./followup-waivers.ts";
import type { ActionBook } from "./failures.ts";
import type {
  ApplyStage,
  DispatchSection,
  DrivenPr,
  MarkedPr,
  RepoReport,
  RepoTarget,
} from "./types.ts";
import { currentMs } from "../../shared/time.ts";
import { redriveAllowanceOf } from "./redrive-config.ts";
import { tagPrefixOf } from "./release-needs.ts";
import { type OwnerPermit, runOwnerEffect } from "./owner-effects.ts";

/**
 * The apply state of a tick run with `--apply` and a machine file; why it was
 * withheld when no slot can be told free or the rotation cannot be kept;
 * `null` for a report.
 */
export function applyState(
  options: TickOptions,
  runtime: SessionRuntime,
  records: ReadRecord[],
  nowMs: number,
  unreadable: string[],
  startedAt: number,
  weights?: import("./local-weights.ts").AccountWeights,
  drivers?: HostDrivers,
): ApplyState | { withheld: string } | null {
  const machine = options.machine ?? null;
  if (!options.apply || machine === null) return null;
  // A record that cannot be read may belong to a live wrapper, so its slot and
  // pull request cannot be told apart from a free one: launch nothing.
  if (unreadable.length > 0)
    return {
      withheld: `${unreadable.length} launch record(s) do not read, so no slot can be told free`,
    };
  // A driver no record started still holds its account's slot: unread, no slot can be told free either.
  if (drivers !== undefined && !drivers.ok)
    return {
      withheld: `the host's live drivers do not read (${drivers.failure.reason}), so no slot can be told free`,
    };
  // A rotation cursor that cannot be recorded would repeat: launch nothing.
  const tick = nextTickIndex();
  if (typeof tick !== "number")
    return { withheld: `the rotation cursor cannot be kept: ${tick.failed}` };
  return {
    machine,
    runtime,
    records,
    table: slotTable(
      machine.accounts,
      records,
      nowMs,
      undefined,
      weights,
      driversOf(drivers),
      machine.wallBackoffMs,
    ),
    weights,
    last: lastAccount(records),
    rotationCursors: readRotationCursors(stateDb()),
    passDeadlineSec: passTimeoutSeconds(),
    codexOptIn: hostCodexOptIn(),
    ...(drivers === undefined ? {} : { drivers }),
    startedAt,
    tick,
    repos: options.repos.length,
    preflight: newPreflight(machine),
  };
}

/**
 * Runs one stage of a repository's `--apply` inside its own defect
 * boundary, charged to the apply phase unless `inApply` is false (the
 * close, which times its own phases).
 */
export type StageGuard = (
  stage: ApplyStage,
  run: () => Promise<void>,
  inApply?: boolean,
) => Promise<void>;

/**
 * Act on one observed and planned repository; nothing without `--apply`.
 * Its own claims end now; its launches and notifications are handed to
 * `context.pending`, run in turns once every repository is gathered, and
 * `project` runs before its notifications are delivered, `after`, the
 * close, when its last turn is done; `guard` bounds each stage of them.
 */
export async function actObserved(
  context: TickContext,
  observation: RepoObservation,
  hooks: {
    guard: StageGuard;
    /** The label projection, run ahead of the notices so their failure alerts stand against its rows. */
    project: () => Promise<void>;
    after: () => Promise<void>;
  },
): Promise<void> {
  const apply = context.apply;
  if (apply === null) return;
  const { opened, forge, ctx, claims } = observation;
  const { repo, section, report } = opened;
  if (opened.ownerPermit !== undefined) {
    apply.ownerPermits ??= new Map();
    apply.ownerPermits.set(repo.slug, opened.ownerPermit);
  }
  // The tracker stages of this repository, a steward's resume of one included, are checked against its tracker.
  const tracker = trackerTargetOf(opened, observation.tracked);
  if (tracker !== null) apply.preflight?.targets.set(repo.slug, tracker);
  // Every launch for this repository is checked against its own allow list, as its default branch holds it.
  apply.allowedProviders ??= new Map();
  apply.allowedProviders.set(repo.slug, section.allowedProviders ?? null);
  // A drive's conflict handoff applies only while a conflict re-drive can follow it.
  apply.conflictRedrives ??= new Map();
  apply.conflictRedrives.set(
    repo.slug,
    redriveAllowanceOf(section, context.options.machine).conflict,
  );
  apply.conflictClaims ??= new Map();
  apply.conflictClaims.set(repo.slug, { claims, host: ctx.host });
  // A steward resume can launch a pickup before the ordinary pickup stage, so
  // it meets the same unreadable-serialization boundary; its other records
  // (follow-ups, needs, facets, causes, re-arms) do not launch pickups.
  const undecided = serialUndecided(observation);
  if (report.redBase !== undefined)
    await hooks.guard("pickup", async () =>
      releaseRedBaseReservations(
        apply,
        repo.slug,
        report,
        section,
        observation.tracked.pickups,
      ),
    );
  await hooks.guard("steward", () =>
    applyStewardRecords(apply, observation, undecided),
  );
  await hooks.guard("merge", () => applyDelegatedMerge(context, observation));
  const book = bookOf(context, repo.slug, report);
  await endOwnClaims(ctx, report, {
    claims,
    forge,
    records: allRecords(context),
    outcomes: readOutcomes(repo.slug),
    nowMs: context.nowMs,
    book,
    rerunsHeld: context.rerunsHeld ?? null,
    ...(observation.armsSettled === undefined
      ? {}
      : { armsSettled: observation.armsSettled }),
  });
  apply.sessionsOf ??= new Map();
  apply.sessionsOf.set(repo.slug, observation.sessions);
  if (releaseStationOn(opened))
    await hooks.guard(
      opened.stages.has("followup") ? "followup" : "notify",
      () =>
        settleReleaseHandoff({
          repo,
          values: opened.values,
          report,
          now: context.nowMs,
          bound: tickBound(context),
        }),
    );
  const inputs: ApplyInputs = {
    hostStanding: standingHostNoticeKeys(
      context.weights,
      context.options.machine,
      context.nowMs,
      apply.root ?? stateRoot(),
    ),
    ownerPermit: opened.ownerPermit,
    forge,
    repo,
    runtime: context.runtime,
    pickupArms: pickupArms(allRecords(context), repo),
    section,
    tracked: observation.tracked,
    admitPickups: (wanted, launch) =>
      planOverlap(context, observation, wanted, launch),
    login: forge.login,
    merged: forge.merged,
    drives: observation.drives,
    join: observation.join,
    sessions: observation.sessions,
    rerunsHeld: context.rerunsHeld ?? null,
    serialUndecided: serialUndecided(observation),
    shared: ctx,
    unplaced: withheldFromReplay(afterWait(context, observation.serialized)),
    book,
    values: opened.values,
    tiers: tierReader({
      values: opened.values,
      root: repo.path,
      defaultBranch: repo.defaultBranch,
      catalog: observation.overlap?.catalog ?? null,
    }),
    stewardRedrive: opened.owner && opened.stages.has("steward"),
    about: aboutTargets(
      repo.slug,
      context.lineInputs.get(report.path),
      report.unplaced,
    ),
    answers: () => {
      const lineInput = context.lineInputs.get(report.path);
      return settleStationAnswers(
        repo.slug,
        report,
        stationContextOf(repo.slug, lineInput),
        stationPorts({
          repo,
          enabled: opened.stages,
          section,
          shared: ctx,
          login: forge.login,
          tracker: observation.tracked.tracker,
          trackerView: observation.tracked.view,
          issueRepository: observation.tracked.issueRepository,
          bound: tickBound(context),
          rerunBound: () => rerunBound(context),
          tagPrefix: tagPrefixOf(opened.values),
          links: lineInput?.links,
          sessions: () => readSessions(context.runtime, repo, observation.join),
          ownerPermit: opened.ownerPermit,
        }),
      );
    },
    recordActReadFailure: (pr) => {
      context.actReadFailed ??= new Set();
      context.actReadFailed.add(`${repo.slug.toLowerCase()}#${pr}`);
    },
  };
  context.pending.push({
    repo: report.path,
    applyRearmRequests: () =>
      applyStages(
        apply,
        opened.stages,
        report,
        inputs,
        "requests",
        hooks.guard,
      ),
    apply: (group) =>
      applyStages(apply, opened.stages, report, inputs, group, hooks.guard),
    finish: () =>
      hooks
        .guard("steward", () =>
          applySteward(
            apply,
            observation,
            stationContextOf(repo.slug, context.lineInputs.get(report.path)),
          ),
        )
        .then(() =>
          applyStages(
            apply,
            opened.stages,
            report,
            inputs,
            "finish",
            hooks.guard,
            hooks.project,
          ).then(() =>
            // `after` times its own phases: a boundary of its own, outside the apply timer.
            hooks.guard("close", hooks.after, false),
          ),
        ),
  });
}

/** The pull requests no pending launch of theirs is replayed for: those whose place cannot be told, and those held behind another member of their group. */
export function withheldFromReplay(
  serialized: Pick<Contention, "held" | "unplaced">,
): ReadonlyMap<number, string> {
  const out = new Map(serialized.unplaced);
  for (const [pr, { area, leader }] of serialized.held)
    if (!out.has(pr)) out.set(pr, `held in ${area} behind PR #${leader}`);
  return out;
}

/** What `--apply` acts on for one repository, as its tick read it. */
interface ApplyInputs {
  ownerPermit: OwnerPermit | undefined;
  forge: ForgeRead;
  pickupArms: PickupArms;
  repo: RepoTarget;
  runtime: SessionRuntime;
  section: DispatchSection;
  tracked: Tracked;
  admitPickups: NonNullable<PickupContext["admit"]>;
  login: string | null;
  merged: MarkedPr[];
  drives: DrivenPr[];
  join: JoinTargets;
  sessions: SessionsReport;
  rerunsHeld: string | null;
  /** Why serialization could not be decided this tick; `null` when it was. */
  serialUndecided: string | null;
  shared: SharedContext;
  /** Pull requests whose place in a serialized group this tick cannot tell, by number and why. */
  unplaced: ReadonlyMap<number, string>;
  /** The failure ledger's book of the repository's actions. */
  book: ActionBook | null;
  /** The repository's configuration as the tick read it. */
  values: Record<string, unknown>;
  /** The pickup tier derivation, over the default-branch catalog observe read. */
  tiers: TierReader;
  stewardRedrive: boolean;
  /** A target's title and link as this tick's reads gave them (`aboutTargets`). */
  about: (target: string) => { title: string | null; url: string | null };
  /** Read the answers to the needs' framed decisions and act on the ones that count (`station-answers.ts`). */
  answers: () => Promise<void>;
  /** The host notices outside the failure ledger that stand this tick (`standingWeightsKeys`). */
  hostStanding: readonly string[] | null;
  /** Note a pull request whose launch-time fresh read failed in the act phase. */
  recordActReadFailure?: (pr: number) => void;
}

/**
 * An automation pull request read again, with the unresolved review threads
 * the adoption rule reads of it and the view does not carry; `unreadable`,
 * with why, when the count does not read, so the launch is not acted on. A
 * pull request a person's `drive` or `rearm` label asks for, or one already
 * failing a check or conflicting, needs no count: the request or the trouble
 * does not wait on it.
 */
async function withThreads(
  slug: string,
  pr: ListedPr,
  own: readonly string[],
  asked: boolean,
): Promise<Outcome<ListedPr, "unreadable">> {
  if (asked || !isAutomation(pr, own)) return ok(pr);
  // Trouble already observed admits the launch; the thread count is only needed to find trouble.
  if (pr.failingChecks === true || pr.mergeable === "CONFLICTING")
    return ok(pr);
  const threads = await unresolvedThreadCount(slug, pr.number);
  if (!threads.ok)
    return failed(
      "unreadable",
      `its unresolved review threads do not read: ${threads.failure.reason}`,
    );
  return ok({ ...pr, unresolvedThreads: threads.value });
}

/** Whether the pickup, a served assignment or a person's label asks for a drive. */
function asksForDrive(
  pickupArms: PickupArms,
  labels: LabelConfig | null,
  adoption: Adoption | null,
  pr: ListedPr,
): boolean {
  if (pickupAsked(pickupArms, pr)) return true;
  if (assignedToServed(pr, adoption, labels) !== null) return true;
  return (
    labels !== null &&
    (hasCommand(labels, pr.labels, "drive") ||
      hasCommand(labels, pr.labels, "rearm"))
  );
}

/** The rearm requests whose pull request no longer asks for one are retired, by the host that owns the repository. */
async function retireRequests(
  apply: ApplyState,
  enabled: ReadonlySet<string>,
  report: RepoReport,
  inputs: ApplyInputs,
  labels: LabelConfig | null,
  guard: StageGuard,
): Promise<void> {
  if (labels === null || !inputs.shared.owner || !enabled.has("rearm")) return;
  const asking = inputs.forge.openReadable
    ? new Set(
        inputs.forge.open
          .filter((pr) => pr.labels?.includes(commandLabel(labels, "rearm")))
          .map((pr) => pr.number),
      )
    : null;
  await guard("rearm", () =>
    retireRearmRequests(
      apply,
      inputs.repo.slug,
      report,
      labels,
      inputs.drives,
      asking,
      inputs.login,
    ),
  );
}

/** The runtime's closer of a merged pull request's idle run tabs, held to the tick's time left; none where the runtime opens no run tabs. */
function closeTabsOf(
  runtime: SessionRuntime,
  apply: ApplyState,
): { closeTabs?: CloseTabs } {
  const close = runtime.closeIdleTabs?.bind(runtime);
  if (close === undefined) return {};
  return {
    closeTabs: (subjects, path) =>
      close(subjects, path, timeLeftMs(apply) ?? undefined),
  };
}

/**
 * `--apply` for one repository: the launch stages its machine-file entry
 * enables, in this tick's turn, then its nudges and notifications, which
 * open no session and so share no turn; each inside `guard`.
 */
async function applyStages(
  apply: ApplyState,
  enabled: ReadonlySet<string>,
  report: RepoReport,
  inputs: ApplyInputs,
  group: LaunchGroup | "requests" | "finish",
  guard: StageGuard,
  project?: () => Promise<void>,
): Promise<void> {
  const { repo, runtime, section, tracked, login, join } = inputs;
  const fresh = () => readSessions(runtime, repo, join);
  const labels = section.labels.enabled ? section.labels : null;
  const drive = (): FreshDrive => ({
    read: async (pr, steward) => {
      try {
        const read = await freshDriveReading(inputs, labels, pr, steward);
        if (
          (!read.ok && read.failure.code !== "not-open") ||
          (read.ok && read.value?.readFailed === true)
        )
          inputs.recordActReadFailure?.(pr);
        return read.ok && read.value !== null
          ? ok(
              withToolFailureRearm(
                read.value,
                apply.records.filter((r) => r.record.repo === repo.slug),
              ),
            )
          : read;
      } catch (error) {
        inputs.recordActReadFailure?.(pr);
        throw error;
      }
    },
    held: (pr) => hasCommand(section.labels, pr.labels, "hold"),
    stewardRedrive:
      inputs.stewardRedrive &&
      stewardRedriveAllowed(apply.machine.steward, inputs.values),
    labelWrites: labels !== null,
    claimer: launchClaimer(inputs.shared),
    self: login,
    unplaced: inputs.unplaced,
  });
  const stages: Array<[ApplyStage, () => Promise<void>]> = [
    [
      "rearm",
      async () => {
        if (enabled.has("rearm"))
          await applyDrives(
            apply,
            repo,
            report,
            inputs.sessions,
            drive(),
            group === "requests" ? "requested" : "automatic",
          );
      },
    ],
    [
      "pickup",
      async () => {
        const { tracker, keys } = tracked;
        if (enabled.has("pickup") && tracker !== null && keys)
          await applyPickups(apply, repo, report, {
            admit: inputs.admitPickups,
            section,
            values: inputs.values,
            tiers: inputs.tiers,
            tracker,
            keys,
            branchPattern: join.branchPattern,
            ...(tracked.servedPolicy === undefined
              ? {}
              : { servedPolicy: tracked.servedPolicy }),
            sessions: fresh,
            rerunsHeld: inputs.rerunsHeld,
            serialUndecided: inputs.serialUndecided,
            linkedPrChanged: async (item) => {
              const left = timeLeftMs(apply);
              if (left !== null && left <= 0)
                return "the tick deadline expired before linked pull requests could be checked";
              const open = await openPullRequests(
                repo.slug,
                { labels: true, closingReferences: true },
                left === null ? undefined : Math.max(0.001, left / 1000),
              );
              if (!open.ok)
                return `the open pull requests could not be checked: ${open.failure.reason}`;
              const links = workLinks(
                open.value.map((pr) => ({
                  number: pr.number,
                  url: pr.url,
                  headRefName: pr.headRefName,
                  body: pr.body ?? "",
                  closing: pr.closingIssuesReferences ?? null,
                })),
                {
                  keys,
                  branchPattern: join.branchPattern,
                  repository: repo.slug,
                  issueRepository: tracked.issueRepository,
                },
              ).prsOf(item);
              if (links === null)
                return "whether an open pull request carries the item could not be read completely";
              return links.length === 0
                ? null
                : `an open pull request now carries the item: ${links.map((pr) => `#${pr.number}`).join(", ")}`;
            },
          });
      },
    ],
    [
      "followup",
      async () => {
        if (enabled.has("followup")) {
          const waivers = readTerminalWaivers(repo.slug, apply.root);
          await applyFollowups(apply, repo, report, {
            section,
            values: inputs.values,
            login,
            merged: inputs.merged,
            sessions: fresh,
            shared: inputs.shared,
            ...closeTabsOf(runtime, apply),
            waived: (pr: number) => waivedFor(waivers, pr),
            ...(labels === null
              ? {}
              : {
                  holdReason: async (pr: number) => {
                    const read = await pullRequestLabels(repo.slug, pr);
                    if (!read.ok) return read;
                    const now = read.value;
                    if (hasCommand(labels, now, "hold"))
                      return ok("a person's hold label is on it now");
                    return ok(
                      labels.onlyLabeled && !carriesSet(labels, now)
                        ? "it carries no dispatch label now"
                        : null,
                    );
                  },
                }),
          });
        }
      },
    ],
  ];
  for (const [stage, run] of launchStageOrder(
    stages,
    group === "requests" ? "drives" : group,
    apply.tick ?? 0,
    apply.repos ?? 1,
  ))
    await guard(stage, run);
  if (group !== "finish") return;
  // A stalled pickup's finished work moves to pr_open on the host that owns the repository, as one of the dispatcher's own tracker writes.
  await guard("pickup", async () => {
    if (enabled.has("pickup") && inputs.shared.owner && tracked.tracker)
      await applyPrOpenMoves(report, tracked.tracker, {
        left: () => timeLeftMs(apply),
        sessions: fresh,
        ...(inputs.ownerPermit === undefined
          ? {}
          : { ownerPermit: inputs.ownerPermit }),
      });
  });
  // The nudges first: a nudge that went unanswered is notified in the same tick.
  await guard("steer", async () => {
    // Which nudges are wanted is known only from a session listing that read.
    const observed = inputs.sessions.ok && report.records.every((r) => r.ok);
    if (enabled.has("steer"))
      await applySteers(apply, repo.slug, report, inputs.book, observed);
    else retireSteers(report, inputs.book, observed);
  });
  await retireRequests(apply, enabled, report, inputs, labels, guard);
  if (project !== undefined) await guard("close", project, false);
  await guard("notify", async () => {
    // A launch a busy holder refused is notified in the same tick, as a nudge left unanswered is.
    report.actions.push(...holderActions(repo.slug, report.launches));
    // A person's answer to a need's decision is acted on by the host that owns the repository, before it is notified again.
    if (inputs.shared.owner)
      await runOwnerEffect(inputs.ownerPermit, "board", inputs.answers);
    // A host that does not own the repository never notifies for it: the owner does, once.
    if (enabled.has("notify") && inputs.shared.owner)
      await applyNotices(apply, repo, report, inputs.sessions, {
        lingerMs: section.noticesLingerMs,
        renotifyAfterMs: section.renotifyAfterMs,
        branch: section.noticesBranch,
        book: inputs.book,
        about: inputs.about,
        hostStanding: inputs.hostStanding,
        ...(inputs.ownerPermit === undefined
          ? {}
          : { ownerPermit: inputs.ownerPermit }),
        ...noticeOutlets(apply.machine),
      });
  });
}

/** Steward authority always reads a person's holds, including when label projection is disabled. */
async function freshDriveReading(
  inputs: ApplyInputs,
  labels: LabelConfig | null,
  pr: number,
  steward = false,
): Promise<Outcome<DrivenPr | null>> {
  const { repo, login, section } = inputs;
  const view = await openPullRequest(repo.slug, pr, {
    labels: labels !== null || steward,
    // The same-repository guard of first adoption runs on this read too.
    headRepository: readsHeadRepository(section, inputs.pickupArms),
  });
  if (!view.ok) return view;
  const listed = view.value;
  if (labels?.onlyLabeled === true && !carriesSet(labels, listed.labels ?? []))
    return ok(null);
  const adoption = adoptionOf(section, login);
  const counted = await withThreads(
    repo.slug,
    listed,
    ownAuthors(adoption, login),
    // A same-repository trusted bot is adopted while healthy, so its launch
    // does not wait on the trouble count, as adoption and idleness read it.
    asksForDrive(inputs.pickupArms, labels, adoption, listed) ||
      (listed.isCrossRepository === false &&
        trustedBot(listed.author, adoption)),
  );
  if (!counted.ok) return counted;
  const [again] = await readDrives(
    repo.slug,
    login,
    [counted.value],
    currentMs(),
    labels,
    adoption,
    {
      pickupArms: inputs.pickupArms,
      reviewer: {
        cwd: repo.path,
        ...(section.reviewerFailures === undefined
          ? {}
          : { policy: section.reviewerFailures }),
      },
    },
  );
  if (again === undefined) return ok(null);
  if (steward) return ok({ ...again, labels: listed.labels ?? [] });
  return ok(again);
}
