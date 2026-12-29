/** The tick applies a previous steward pass's records after checking today's facts. */
import { parseTrackerLabels } from "../../shared/tracker-labels.ts";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { factsOf } from "./actions/drive-hold.ts";
import { readRoomMs, replayable, type ApplyState } from "./actions/launch.ts";
import { localRecoverySpent } from "./no-cause-stops.ts";
import { RECOVERY_FACTS, sameFacts } from "./recovery-facts.ts";
import { readFailureOf } from "./read-failures.ts";
import { classed } from "./sources/base-heads.ts";
import {
  pullRequestChecks,
  STEWARD_CHECK_HISTORY_READS,
} from "./steward-evidence-forge.ts";
import { takeStewardForgeReads } from "./steward-evidence.ts";
import {
  passedFailingCheck,
  stewardRedriveAllowed,
  stewardRedroveHead,
} from "./steward-redrive.ts";
import { applyStewardCause } from "./steward-causes.ts";
import { applyRerunRecord } from "./steward-rerun-apply.ts";
import { applyStewardFacet, reconcileStewardFacet } from "./steward-facets.ts";
import { projectStewardNeed } from "./steward-needs.ts";
import { resumeSteward } from "./steward-resume.ts";
import { applyStewardSettle, replaySettle } from "./steward-settle.ts";
import {
  applyStewardRetryFollowup,
  replayRetryFollowup,
} from "./steward-retry-followup.ts";
import {
  claimStewardRecord,
  markStewardEffect,
  readStewardDigest,
  recordBelongsToDigest,
  rearmableBySteward,
  refuseStewardRecord,
  REARM_OUTSIDE_DIGEST,
  releaseStewardRecord,
  STEWARD_REFUSED,
  STEWARD_REFUSED_OPEN,
  stewardRecords,
  type KeptStewardRecord,
  type StewardDigest,
  type StewardRecord,
} from "./steward.ts";
import type { RepoObservation } from "./tick-observe.ts";
import type { Action, DrivenPr, StaleCause } from "./types.ts";
import { currentMs } from "../../shared/time.ts";

import { REARM_DUPLICATE, rearmFacts } from "./steward-rearms.ts";

type Rearm = Extract<StewardRecord, { kind: "rearm" }>;
type Redrive = Extract<StewardRecord, { kind: "redrive" }>;
type Need = Extract<StewardRecord, { kind: "need" }>;
type Facet = Extract<StewardRecord, { kind: "facet" }>;
type ReadCheckHistory = (
  pr: number,
) => ReturnType<typeof pullRequestChecks> | null;
type ApplyRecordInput = {
  state: ApplyState;
  observation: RepoObservation;
  kept: KeptStewardRecord;
  records: KeptStewardRecord[];
  serialUndecided: string | null;
  readHistory: ReadCheckHistory;
  digest: StewardDigest;
};

async function replayResumes(
  state: ApplyState,
  observation: RepoObservation,
  records: KeptStewardRecord[],
  serialUndecided: string | null,
): Promise<void> {
  for (const pending of replayable(state, observation.opened.repo.slug, [
    "pickup",
    "followup",
  ])) {
    if (pending.stewardResume === undefined) continue;
    const witness = records.find(
      (r) =>
        r.applied &&
        r.effect === pending.id &&
        r.value.kind === "resume" &&
        r.value.record === pending.stewardResume,
    );
    if (witness?.value.kind === "resume")
      await resumeSteward(
        state,
        observation,
        witness.id,
        witness.value,
        pending,
        serialUndecided,
      );
  }
}

function availableRecord(state: ApplyState, kept: KeptStewardRecord): boolean {
  if (!kept.applied) return true;
  if (kept.value.kind === "facet" && kept.effect === null) return true;
  if (
    (kept.value.kind !== "rearm" && kept.value.kind !== "redrive") ||
    kept.effect !== null
  )
    return false;
  const launched = state.records.find(
    (r) => r.record.stewardDecision === kept.id,
  );
  if (launched) {
    markStewardEffect(kept.id, launched.record.id, state.root);
    return false;
  }
  releaseStewardRecord(kept.id, state.root);
  return true;
}

function applyNeed(
  state: ApplyState,
  observation: RepoObservation,
  kept: KeptStewardRecord,
  record: Need,
  digest: StewardDigest,
): void {
  const prior = digest.drives.find((p) => `PR #${p.number}` === record.target);
  const current = observation.drives.find(
    (p) => `PR #${p.number}` === record.target,
  );
  if (prior && (!current || !sameFacts(factsOf(prior), factsOf(current))))
    return;
  projectStewardNeed(observation.opened.report.actions, record, digest.needs);
  if (!kept.applied) claimStewardRecord(kept.id, state.root);
}

async function applyFacet(
  state: ApplyState,
  observation: RepoObservation,
  kept: KeptStewardRecord,
  record: Facet,
  digest: StewardDigest,
): Promise<void> {
  const tracker = observation.tracked.tracker;
  if (tracker === null) return;
  const labels = parseTrackerLabels(observation.opened.values);
  if (kept.applied) {
    const recovered = await reconcileStewardFacet(tracker, record);
    if (!recovered.ok) {
      observation.opened.report.unplaced.push({
        record: "tracker",
        target: record.target,
        reason: recovered.failure.reason,
      });
      return;
    }
    if (recovered.value !== null) {
      markStewardEffect(kept.id, recovered.value, state.root);
      return;
    }
    releaseStewardRecord(kept.id, state.root);
  }
  if (!claimStewardRecord(kept.id, state.root)) return;
  const done = await applyStewardFacet(
    tracker,
    record,
    digest.queue,
    { hitl: labels.hitl, manualOps: labels.manualOps },
    observation.opened.ownerPermit,
  );
  if (done.ok) {
    markStewardEffect(kept.id, done.value, state.root);
  } else {
    releaseStewardRecord(kept.id, state.root);
    observation.opened.report.unplaced.push({
      record: "tracker",
      target: record.target,
      reason: done.failure.reason,
    });
  }
}

function duplicateRearm(
  records: KeptStewardRecord[],
  kept: KeptStewardRecord,
  record: Rearm,
  facts: string,
  actions: readonly Action[],
): boolean {
  return (
    actions.some(
      (action) =>
        action.target === record.target &&
        action.steward !== undefined &&
        sameFacts(action.steward.facts, record.facts),
    ) ||
    records.some(
      (r) =>
        r.id !== kept.id &&
        ((r.applied && r.effect !== null && r.effect !== "refused") ||
          (r.id < kept.id &&
            r.refusal?.facts === facts &&
            r.refusal.reason !== REARM_OUTSIDE_DIGEST &&
            r.refusal.reason !== REARM_DUPLICATE)) &&
        r.value.kind === "rearm" &&
        r.value.target === record.target &&
        sameFacts(r.value.facts, record.facts),
    )
  );
}

/** Rearms and widened CI retries draw from the same recovery budget. */
function offerRecovery(
  state: ApplyState,
  observation: RepoObservation,
  pr: DrivenPr,
  action: Pick<Action, "reason" | "steward" | "redrive" | "facts">,
): void {
  const target = `PR #${pr.number}`;
  const spent = localRecoverySpent(
    observation.opened.repo.slug,
    pr.number,
    state.records,
    currentMs(),
  );
  if (spent !== null) {
    observation.opened.report.unplaced.push({
      record: "forge",
      target,
      reason: `Investigate: ${spent}`,
    });
    return;
  }
  observation.opened.report.actions.push({
    stage: "rearm",
    target,
    record: "forge",
    evidence: pr.evidence,
    ...action,
  });
}

function applyRearm(
  state: ApplyState,
  observation: RepoObservation,
  kept: KeptStewardRecord,
  record: Rearm,
  digest: StewardDigest,
  records: KeptStewardRecord[],
): void {
  const pr = observation.drives.find(
    (p) => `PR #${p.number}` === record.target,
  );
  const held = pr ? observation.held.has(pr.number) : false;
  const facts = rearmFacts(pr, held);
  const duplicate = duplicateRearm(
    records,
    kept,
    record,
    facts,
    observation.opened.report.actions,
  );
  const refusal = rearmRefusal(record, pr, held, duplicate);
  if (refusal !== null) refuseRearm(state, observation, kept, facts, refusal);
  if (refusal !== null || !pr) return;
  if (!String(pr.evidence.handoff ?? "").trim() && !digest.history?.length)
    return;
  offerRecovery(state, observation, pr, {
    reason: record.reason,
    facts: `${RECOVERY_FACTS}${record.facts.replace(/^recovery: /, "")}`,
    steward: { id: kept.id, facts: record.facts },
  });
}

function currentCiStop(
  pr: DrivenPr,
  prior: DrivenPr | undefined,
  held: boolean,
): StaleCause | null {
  const stale = pr.stewardRedrive;
  if (
    stale?.mechanicalStop !== "ci-repair" ||
    pr.evidence.exit !== DRIVE_EXIT.CI_REPAIR_SPENT ||
    prior === undefined ||
    prior.stewardRedrive?.change !== stale.change ||
    !sameFacts(factsOf(prior), factsOf(pr)) ||
    !rearmableBySteward(pr, held) ||
    Number(pr.evidence.parked ?? 0) > 0
  )
    return null;
  return stale;
}

function frameRedrive(observation: RepoObservation, target: string): void {
  for (const action of observation.opened.report.actions) {
    if (action.target !== target || action.cause !== "needs-person") continue;
    action.evidence.stewardAsk =
      "Should this pull request get another drive after its CI retry was spent?";
    action.evidence.stewardAct = "Decide";
    action.reason =
      "Host or repository policy leaves the extra CI re-drive to a person.";
  }
}

function refuse(
  state: ApplyState,
  kept: KeptStewardRecord,
  reason: string,
  facts: string,
): void {
  refuseStewardRecord(kept.id, { reason, facts }, state.root);
}

/** Check and schedule the narrowly widened CI flake re-drive. */
async function applyRedrive(
  state: ApplyState,
  observation: RepoObservation,
  kept: KeptStewardRecord,
  record: Redrive,
  digest: StewardDigest,
  readHistory: ReadCheckHistory,
): Promise<void> {
  const pr = observation.drives.find(
    (drive) => `PR #${drive.number}` === record.target,
  );
  if (pr === undefined) {
    refuse(state, kept, "the redrive's drive no longer reads", "missing drive");
    return;
  }
  const facts = factsOf(pr);
  const prior = digest.drives.find((drive) => drive.number === pr.number);
  const stale = currentCiStop(pr, prior, observation.held.has(pr.number));
  if (stale === null) {
    refuse(state, kept, "the spent CI stop changed or is held", facts);
    return;
  }
  if (
    stewardRedroveHead(
      observation.opened.repo.slug,
      pr.number,
      stale.change,
      state.root,
    )
  ) {
    refuse(
      state,
      kept,
      "the steward already granted an extra drive for this head",
      facts,
    );
    return;
  }
  if (
    !stewardRedriveAllowed(state.machine.steward, observation.opened.values)
  ) {
    frameRedrive(observation, record.target);
    return;
  }
  const history = await readHistory(pr.number);
  if (history === null) {
    observation.opened.report.unplaced.push({
      record: "forge",
      target: record.target,
      reason:
        "the tick's steward forge-read allowance has no room for the redrive's check history; the proposal waits for the next tick",
    });
    return;
  }
  if (!history.ok) {
    observation.opened.report.unplaced.push({
      record: "forge",
      target: record.target,
      reason: history.failure.reason,
      readFailed: true,
      ...classed(readFailureOf(history.failure)),
    });
    return;
  }
  if (
    stale.change !==
      `head ${history.value.head}, stopped ${DRIVE_EXIT.CI_REPAIR_SPENT}` ||
    !passedFailingCheck(history.value, String(pr.evidence.heartbeat ?? ""))
  ) {
    refuse(
      state,
      kept,
      "the current check history does not prove a flake",
      facts,
    );
    return;
  }
  offerRecovery(state, observation, pr, {
    reason: "a checked flake history permits one additional CI re-drive",
    facts: `${RECOVERY_FACTS}${facts}`,
    redrive: stale,
    steward: { id: kept.id, facts, kind: "redrive" },
  });
}

function rearmRefusal(
  record: Rearm,
  pr: DrivenPr | undefined,
  held: boolean,
  duplicate: boolean,
): string | null {
  if (duplicate) return REARM_DUPLICATE;
  if (!pr) return "the drive is absent from the current observation";
  if (pr.stewardRedrive !== undefined)
    return "the drive already has a steward redrive";
  if (!rearmableBySteward(pr, held))
    return "the drive is no longer eligible for steward rearm";
  if (!sameFacts(factsOf(pr), record.facts))
    return "the drive facts changed since the proposal";
  return null;
}

function refuseRearm(
  state: ApplyState,
  observation: RepoObservation,
  kept: KeptStewardRecord,
  facts: string,
  reason: string,
): void {
  const refusal = { facts, reason };
  if (!refuseStewardRecord(kept.id, refusal, state.root)) return;
  Object.assign(kept, { applied: true, effect: STEWARD_REFUSED, refusal });
  observation.opened.report.unplaced.push({
    record: "runtime",
    target: `steward record ${kept.id}`,
    reason,
  });
}

function refuseOutsideDigest(
  state: ApplyState,
  observation: RepoObservation,
  kept: KeptStewardRecord,
): void {
  if (kept.value.kind === "rearm") {
    const target = kept.value.target;
    const pr = observation.drives.find(
      (drive) => `PR #${drive.number}` === target,
    );
    refuseRearm(
      state,
      observation,
      kept,
      rearmFacts(pr, pr ? observation.held.has(pr.number) : false),
      REARM_OUTSIDE_DIGEST,
    );
    return;
  }
  if (kept.value.kind === "facet") {
    const { target, facet } = kept.value;
    const reason = `${facet} on ${target} was not offered as a writable facet in the steward digest`;
    if (refuseStewardRecord(kept.id, { reason, facts: facet }, state.root))
      observation.opened.report.unplaced.push({
        record: "runtime",
        target: `steward record ${kept.id}`,
        reason,
      });
    return;
  }
  if (claimStewardRecord(kept.id, state.root))
    markStewardEffect(
      kept.id,
      kept.value.kind === "resume" ? STEWARD_REFUSED_OPEN : "refused",
      state.root,
    );
  observation.opened.report.unplaced.push({
    record: "runtime",
    target: `steward record ${kept.id}`,
    reason: REARM_OUTSIDE_DIGEST,
  });
}

async function applyOne(
  state: ApplyState,
  observation: RepoObservation,
  kept: KeptStewardRecord,
  records: KeptStewardRecord[],
  serialUndecided: string | null,
  readHistory: ReadCheckHistory,
): Promise<void> {
  if (kept.value.kind === "order") return;
  if (kept.effect === "refused") return;
  if (!availableForApply(state, kept)) return;
  const digest = readStewardDigest(kept.run, state.root);
  if (!digest.ok) {
    // A previously claimed record may be recovering an interrupted external
    // write. Keep that witness for the next readable digest rather than
    // projecting the same unreadable source as a fresh runtime failure.
    if (kept.applied) return;
    observation.opened.report.unplaced.push({
      record: "runtime",
      target: `steward run ${kept.run}`,
      reason: digest.failure.reason,
    });
    return;
  }
  if (!recordBelongsToDigest(kept.value, digest.value)) {
    refuseOutsideDigest(state, observation, kept);
    return;
  }
  if (kept.value.kind === "need")
    return applyNeed(state, observation, kept, kept.value, digest.value);
  return applyRecord({
    state,
    observation,
    kept,
    records,
    serialUndecided,
    readHistory,
    digest: digest.value,
  });
}

function availableForApply(
  state: ApplyState,
  kept: KeptStewardRecord,
): boolean {
  return (
    kept.value.kind === "need" ||
    replaySettle(kept) ||
    replayRetryFollowup(kept) ||
    availableRecord(state, kept)
  );
}

async function applyRecord({
  state,
  observation,
  kept,
  records,
  serialUndecided,
  readHistory,
  digest,
}: ApplyRecordInput): Promise<void> {
  if (kept.value.kind === "need" || kept.value.kind === "order") return;
  if (
    kept.value.kind === "resume" ||
    kept.value.kind === "facet" ||
    kept.value.kind === "settle" ||
    kept.value.kind === "retry-followup" ||
    kept.value.kind === "cause"
  )
    return applyOrdinaryRecord({
      state,
      observation,
      kept,
      serialUndecided,
      digest,
    });
  return applyRecoveryRecord({
    state,
    observation,
    kept,
    records,
    readHistory,
    digest,
  });
}

async function applyOrdinaryRecord({
  state,
  observation,
  kept,
  serialUndecided,
  digest,
}: Pick<
  ApplyRecordInput,
  "state" | "observation" | "kept" | "serialUndecided" | "digest"
>): Promise<void> {
  switch (kept.value.kind) {
    case "resume":
      return resumeSteward(
        state,
        observation,
        kept.id,
        kept.value,
        undefined,
        serialUndecided,
      );
    case "facet":
      return applyFacet(state, observation, kept, kept.value, digest);
    case "settle":
      return applyStewardSettle(state, observation, kept, kept.value, digest);
    case "retry-followup":
      return applyStewardRetryFollowup(state, observation, kept, digest);
    case "cause":
      return applyStewardCause(state, observation, kept, kept.value);
    default:
      return;
  }
}

async function applyRecoveryRecord({
  state,
  observation,
  kept,
  records,
  readHistory,
  digest,
}: Pick<
  ApplyRecordInput,
  "state" | "observation" | "kept" | "records" | "readHistory" | "digest"
>): Promise<void> {
  switch (kept.value.kind) {
    case "rearm":
      return applyRearm(state, observation, kept, kept.value, digest, records);
    case "redrive":
      return applyRedrive(
        state,
        observation,
        kept,
        kept.value,
        digest,
        readHistory,
      );
    case "rerun-checks":
      return applyRerunRecord(
        state,
        observation,
        kept,
        kept.value,
        readHistory,
      );
    default:
      return;
  }
}

export async function applyStewardRecords(
  state: ApplyState,
  observation: RepoObservation,
  serialUndecided: string | null = null,
): Promise<void> {
  const { opened } = observation;
  if (
    !opened.owner ||
    !opened.stages.has("steward") ||
    !state.machine.steward?.enabled
  )
    return;
  if (
    opened.ownerPermit !== undefined &&
    !(await opened.ownerPermit("steward"))
  )
    return;
  const records = stewardRecords(opened.repo.slug, state.root);
  await replayResumes(state, observation, records, serialUndecided);
  const histories = new Map<number, ReturnType<typeof pullRequestChecks>>();
  const readHistory: ReadCheckHistory = (pr) => {
    const cached = histories.get(pr);
    if (cached !== undefined) return cached;
    if (!takeStewardForgeReads(observation, STEWARD_CHECK_HISTORY_READS))
      return null;
    const history = pullRequestChecks(pr, observation, () => readRoomMs(state));
    histories.set(pr, history);
    return history;
  };
  for (const kept of records) {
    if (
      opened.ownerPermit !== undefined &&
      !(await opened.ownerPermit("steward"))
    )
      break;
    await applyOne(
      state,
      observation,
      kept,
      records,
      serialUndecided,
      readHistory,
    );
  }
  opened.report.steward = {
    status: "previous records checked",
    records: records.length,
  };
}

/** Reclassification is local to this one checked action and cannot change a person's stop. */
export function stewardFresh(
  pr: DrivenPr | null,
  action: Pick<Action, "steward">,
  held: boolean,
): DrivenPr | null {
  if (
    !pr ||
    !action.steward ||
    !rearmableBySteward(pr, held) ||
    !sameFacts(factsOf(pr), action.steward.facts)
  )
    return pr;
  return {
    ...pr,
    class: "re-armable",
    evidence: { ...pr.evidence, rearm: true },
  };
}
