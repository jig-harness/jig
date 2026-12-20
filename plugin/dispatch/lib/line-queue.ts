/**
 * The line's queue rows: what one repository's tick still has waiting, built
 * the way the line's other parts are (`line.ts`) — a pure function of the
 * tick's records. A row names a planned stage, a follow-up launch waiting on
 * its record, a held serialization or a refused pickup, and what the records
 * hold of its target; nothing is guessed for a target no record read.
 *
 * The evidence and target helpers it exports (`text`, `prNumber`) are the
 * ones the queue and the line's needs share.
 */
import type {
  LineQueued,
  QueueGroup,
  QueuedStage,
} from "./dashboard-contract.ts";
import { SERIAL_UNDECIDED } from "./contention.ts";
import type { RepoView } from "./line.ts";
import {
  type QueuedFields,
  unplacedQueueFields,
} from "./person-pickup-holds.ts";
import type { Action, Evidence, LaunchOutcome, Stage } from "./types.ts";
import { isEpicAcceptanceCause } from "./epic-acceptance-decision.ts";

export function text(evidence: Evidence, field: string): string | null {
  const value = evidence[field];
  return typeof value === "string" && value !== "" ? value : null;
}

/** The queue's stage for a stage the tick's plan names; `undefined` for a stage no account starts. */
function queueStageOf(stage: Stage): QueuedStage | undefined {
  return stage === "pickup" ||
    stage === "rearm" ||
    stage === "followup" ||
    stage === "epic-accept"
    ? stage
    : undefined;
}

export function prNumber(target: string): number | null {
  const found = /^PR #(\d+)$/.exec(target);
  return found === null ? null : Number(found[1]);
}

function isItemTarget(target: string): boolean {
  return prNumber(target) === null;
}

function queued(
  view: RepoView,
  fields: QueuedFields,
  evidence: Evidence = {},
): LineQueued {
  const pr = prNumber(fields.target);
  return {
    stale: false,
    assignedBy: null,
    hold: null,
    launch: null,
    ...fields,
    repo: view.slug,
    pr,
    item: pr === null ? fields.target : null,
    url: view.url(fields.target, evidence),
    title: view.title(fields.target, evidence),
    ...view.linksOf(pr, pr === null ? fields.target : null),
  };
}

/** The launches that hold a slot or will be retried under their record: a session, not a queue entry. */
const STARTED: ReadonlySet<LaunchOutcome["outcome"]> = new Set([
  "launched",
  "retried",
  "lost",
]);

/** Where a launch that did not start leaves its target; with no launch, a stage this tick did not try. */
function groupOf(
  launch: LaunchOutcome | undefined,
  untried: QueueGroup,
): QueueGroup {
  if (launch === undefined) return untried;
  if (launch.outcome === "reported") return "reported";
  if (launch.outcome === "refused") return "never";
  return "starts";
}

function plannedStage(view: RepoView, action: Action): LineQueued | null {
  const launch = view.launchOf(action.target);
  if (launch !== undefined && STARTED.has(launch.outcome)) return null;
  const launchFields =
    launch === undefined
      ? {}
      : {
          launch: {
            outcome: launch.outcome,
            detail: launch.detail,
            ...(launch.waitsOn === undefined
              ? {}
              : { waitsOn: launch.waitsOn }),
          },
        };
  if (action.stage === "rearm") {
    const labelled = view.report.labels?.commands.some(
      (c) => c.target === action.target && c.command === "drive",
    );
    return queued(
      view,
      {
        source: labelled === true ? "label drive" : "re-armable",
        group: groupOf(launch, "starts"),
        stage: "rearm",
        target: action.target,
        why: action.reason,
        stale: action.redrive !== undefined,
        ...launchFields,
      },
      action.evidence,
    );
  }
  if (action.stage === "pickup") {
    const overlap = view.report.overlap?.entries.find(
      (e) => e.item === action.target,
    );
    return {
      ...queued(
        view,
        {
          source: "assigned",
          group: groupOf(launch, "reported"),
          stage: "pickup",
          target: action.target,
          why: action.reason,
          assignedBy: text(action.evidence, "assignedBy"),
          ...launchFields,
        },
        action.evidence,
      ),
      ...(overlap?.reason === undefined ? {} : { overlap: overlap.reason }),
      ...(overlap?.footprintNote === undefined
        ? {}
        : { footprint: overlap.footprintNote }),
    };
  }
  if (action.stage === "followup")
    return queued(
      view,
      {
        source: "merged",
        group: groupOf(launch, "reported"),
        stage: "followup",
        target: action.target,
        why: action.reason,
        ...launchFields,
      },
      action.evidence,
    );
  if (action.stage === "epic-accept")
    return queued(
      view,
      {
        source: "assigned",
        group: groupOf(launch, "reported"),
        stage: action.stage,
        target: action.target,
        why: action.reason,
        ...launchFields,
      },
      action.evidence,
    );
  return null;
}

export function queueOf(view: RepoView): LineQueued[] {
  const planned = view.report.actions
    .map((action) => plannedStage(view, action))
    .filter((q): q is LineQueued => q !== null);
  // A pending follow-up replay has no new planned action: its earlier launch
  // record is what still owns the work. Keep only one that did not start in
  // the queue, so it names what it waits on without duplicating an active
  // session.
  const replayed = view.report.launches
    .filter(
      (launch) =>
        launch.action === "followup" &&
        launch.record !== null &&
        !STARTED.has(launch.outcome) &&
        !view.report.actions.some(
          (action) =>
            action.stage === "followup" && action.target === launch.target,
        ),
    )
    .map((launch) =>
      queued(view, {
        source: "merged",
        group: groupOf(launch, "starts"),
        stage: "followup",
        target: launch.target,
        why: launch.detail,
        launch: {
          outcome: launch.outcome,
          detail: launch.detail,
          ...(launch.waitsOn === undefined ? {} : { waitsOn: launch.waitsOn }),
        },
      }),
    );
  const entry = (
    source: LineQueued["source"],
    group: LineQueued["group"],
    target: string,
    why: string,
    hold: LineQueued["hold"] = null,
    stage: QueuedStage | undefined = undefined,
  ) =>
    queued(view, {
      source,
      group,
      target,
      why,
      hold,
      ...(stage === undefined ? {} : { stage }),
    });
  const serial = (view.report.serialized?.held ?? []).map((h) =>
    entry(
      "held",
      "held",
      h.target,
      h.reason,
      view.stored.holds.find((s) => s.pr === prNumber(h.target)) ?? null,
      queueStageOf(h.stage),
    ),
  );
  // A merged pull request's hold stands down its follow-up: a follow-up held, not an open pull request kept off.
  const labelled = (view.report.labels?.held ?? []).map((h) =>
    h.stage === "followup"
      ? entry("merged", "followup-held", h.target, h.reason, null, "followup")
      : entry("held", "held", h.target, h.reason, null, queueStageOf(h.stage)),
  );
  const unplaced = view.report.unplaced.filter((u) => isItemTarget(u.target));
  // A pickup serialization could not place this tick waits on the next tick's reads.
  const undecided = unplaced
    .filter((u) => u.reason.startsWith(SERIAL_UNDECIDED))
    .map((u) => entry("held", "held", u.target, u.reason, null, "pickup"));
  const refused = unplaced
    .filter(
      (u) =>
        u.record === "tracker" &&
        u.cause !== "epic-plan" &&
        !isEpicAcceptanceCause(u.cause),
    )
    .map((u) => queued(view, { ...unplacedQueueFields(u), stage: "pickup" }));
  const redBase = view.report.quiet
    .filter((row) => row.class === "red-base")
    .map((row) => entry("held", "held", row.target, row.why));
  return [
    planned,
    replayed,
    serial,
    undecided,
    labelled,
    refused,
    redBase,
  ].flat();
}
