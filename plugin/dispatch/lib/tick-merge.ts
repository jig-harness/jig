/** The owner tick's delegated merge, under the same act lock as its launches. */
import { isDeepStrictEqual } from "node:util";
import type { OutboundFailure } from "../../shared/outbound/failure.ts";
import { currentMs, parseMs } from "../../shared/time.ts";
import { readLedgerSnapshot } from "../../skills/drive-pr/scripts/lib/state/ledger-forge.ts";
import type {
  ForgeFacts,
  HeadCheck,
} from "../../skills/drive-pr/scripts/lib/merge-ready.ts";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import type { SummaryReport } from "../../skills/drive-pr/scripts/summary-findings.ts";
import { trustedEntryFor } from "../../skills/drive-pr/scripts/lib/trusted-automation.ts";
import { rulesOf } from "./board.ts";
import { ghJson } from "../../skills/drive-pr/scripts/lib/default-branch.ts";
import { isNeed } from "./line.ts";
import { carriesSet, type LabelConfig } from "./labels.ts";
import type { MergeTrackerFacts } from "./merge-evidence.ts";
import {
  armMergeVerification,
  previouslyAttempted,
  recordMergeMismatch,
  recordMergeSuccess,
  recordMergeRefusal,
  settleMergeJournal,
} from "./merge-journal.ts";
import {
  evaluateMergePolicy,
  parseMergePolicy,
  type MergeAdmission,
  type MergeCertificate,
  type MergeFile,
  type MergePolicy,
} from "./merge-policy.ts";
import { filePaths, workflowPath } from "./merge-policy-paths.ts";
import {
  hostStop,
  mergeVerificationNeed,
  recoverMergeVerification,
} from "./merge-pause.ts";
import { markShadow, mergeSource, shadowVerdict } from "./merge-shadow.ts";
import { MERGE_STAGE_IO, type MergeStageIo } from "./merge-stage-io.ts";
import type { CertifiedMergeOutcome } from "./merge-transport.ts";
import { mergeNeedNotice } from "./notices.ts";
import { readFailureOf } from "./read-failures.ts";
import { readSection } from "./section.ts";
import {
  ended,
  heldTo,
  secondsLeft,
  type TickBound,
} from "./sources/bounded.ts";
import { tickBound, type TickContext } from "./tick-context.ts";
import type { RepoObservation } from "./tick-observe.ts";
import type { DrivenPr } from "./types.ts";

/** One of the stage's records; `ok` is false unless it is a verdict that read, and `pr` names the pull request it is about. */
function reportMerge(
  obs: RepoObservation,
  detail: string,
  {
    pr,
    ok = false,
    failure,
    mergeRefusal = false,
  }: {
    pr?: number;
    ok?: boolean;
    failure?: OutboundFailure | undefined;
    mergeRefusal?: boolean;
  } = {},
): void {
  const read = failure === undefined ? undefined : readFailureOf(failure);
  obs.opened.report.records.push({
    record: "forge",
    source: mergeSource(obs.opened.repo.slug),
    detail,
    ok,
    ...(pr === undefined ? {} : { pr }),
    ...(read === undefined ? {} : { failure: read }),
    ...(mergeRefusal ? { mergeRefusal: true as const } : {}),
  });
}

/** Record a readable policy refusal so the dashboard distinguishes it from a failed read. */
function reportReadableRefusal(
  obs: RepoObservation,
  pr: number,
  detail: string,
): void {
  reportMerge(obs, detail, { pr, ok: true, mergeRefusal: true });
}

/** Record a policy refusal as a visible verdict only when its underlying evidence read. */
function reportPolicyRefusal(
  obs: RepoObservation,
  pr: number,
  detail: string,
  readable: boolean,
): void {
  if (readable) reportReadableRefusal(obs, pr, detail);
  else reportMerge(obs, detail, { pr });
}

interface DriveCertificate extends MergeCertificate {
  generation: number;
  round: number;
}

function certificateOf(drive: DrivenPr): DriveCertificate | null {
  const { verifiedSha, heartbeat, exit, generation, round } = drive.evidence;
  return drive.class === "done" &&
    drive.running !== true &&
    exit === DRIVE_EXIT.CONVERGED &&
    typeof verifiedSha === "string" &&
    /^[0-9a-f]{40}$/.test(verifiedSha) &&
    typeof heartbeat === "string" &&
    Number.isFinite(parseMs(heartbeat)) &&
    typeof generation === "number" &&
    Number.isSafeInteger(generation) &&
    typeof round === "number" &&
    Number.isSafeInteger(round)
    ? { head: verifiedSha, at: heartbeat, generation, round }
    : null;
}

/** Check the tick's own holds, needs and pending launches before reading the forge again. */
function candidate(obs: RepoObservation, drive: DrivenPr): boolean {
  return (
    certificateOf(drive) !== null &&
    (!obs.forge.scoped || obs.forge.inScope.has(drive.number)) &&
    !obs.held.has(drive.number) &&
    !obs.forge.disputed.has(drive.number) &&
    !obs.serialized.held.has(drive.number) &&
    !obs.serialized.unplaced.has(drive.number) &&
    !obs.opened.report.actions.some(
      (action) =>
        action.target === `PR #${drive.number}` &&
        (action.stage === "rearm" || isNeed(action)),
    )
  );
}

function needsPerson(
  obs: RepoObservation,
  drive: DrivenPr,
  reason: string,
  head: string,
): void {
  const slug = obs.opened.repo.slug;
  obs.opened.report.actions.push({
    stage: "notify",
    target: `PR #${drive.number}`,
    record: "forge",
    cause: "needs-person",
    reason,
    evidence: { head: String(drive.evidence.verifiedSha ?? "") },
    notice: mergeNeedNotice(
      slug,
      drive.number,
      drive.url,
      reason,
      `unauthorized at head ${head}`,
    ),
  });
}

function timeout(bound: TickBound | undefined): number {
  return Math.min(secondsLeft(bound) ?? 30, 30);
}

interface MergeSnapshot {
  readStartedAt: number;
  base: { name: string; head: string };
  config: string;
  pulls: ReadonlyMap<number, ForgeFacts>;
  holdLabels: string[];
  labelScope: LabelConfig;
  outcomeLabel: string | null;
}

type CandidateFacts = {
  drive: DrivenPr;
  certificate: DriveCertificate;
  facts: ForgeFacts;
  pull: NonNullable<ForgeFacts["delegated"]>;
};

export interface ReviewEvidence {
  check: HeadCheck;
  summary: SummaryReport;
  timeline?: readonly unknown[];
}

interface Admitted {
  grant: MergeAdmission;
  tracker: MergeTrackerFacts | null;
  review: ReviewEvidence;
  workflowChanges: boolean;
}

/** Whether either side of any compared path changes an Actions workflow. */
export function changesWorkflowFiles(files: readonly MergeFile[]): boolean {
  return files.some((file) => filePaths(file).some(workflowPath));
}

/** Bind the reviewer attempt to the convergence whose heartbeat followed it. */
export function reviewerCheckAtCertificate(
  facts: Pick<ForgeFacts, "checks">,
  policy: MergePolicy,
  grant: MergeAdmission,
  certificate: MergeCertificate,
): HeadCheck | null {
  const selected = policy.classes.find(
    (candidate) => candidate.name === grant.className,
  );
  if (selected === undefined) return null;
  const attempts = facts.checks.filter(
    (check) =>
      check.app === policy.reviewerApp && check.name === selected.reviewerCheck,
  );
  const latest = attempts.reduce<number>(
    (id, check) => Math.max(id, check.id ?? -1),
    -1,
  );
  const current = attempts.filter((check) => check.id === latest);
  const check = current[0];
  if (latest < 0 || current.length !== 1 || check === undefined) return null;
  const started = parseMs(check.startedAt ?? "");
  const completed = parseMs(check.completedAt ?? "");
  return check.state === "success" &&
    Number.isFinite(started) &&
    Number.isFinite(completed) &&
    started <= completed &&
    completed <= parseMs(certificate.at)
    ? check
    : null;
}

/** A readable summary with no finding still awaiting a disposition. */
export function settledReviewSummary(
  report: SummaryReport | null,
): SummaryReport | null {
  return report !== null && report.unaddressed.length === 0 ? report : null;
}

/** Final preflight sees the same summary dispositions and Ready history admission used. */
export function reviewDispositionsMatch(
  expected: Pick<ReviewEvidence, "summary" | "timeline">,
  summary: SummaryReport,
  timeline: readonly unknown[] | undefined,
): boolean {
  return (
    isDeepStrictEqual(summary, expected.summary) &&
    isDeepStrictEqual(timeline, expected.timeline)
  );
}

type EvidenceRead<T> =
  | { ok: true; value: T }
  /** `read` is true when the evidence read and its content is what holds the merge back. */
  | { ok: false; reason: string; read?: boolean };

async function readReviewTimeline(
  obs: RepoObservation,
  candidate: CandidateFacts,
  policy: MergePolicy,
  bound: TickBound | undefined,
): Promise<EvidenceRead<readonly unknown[] | undefined>> {
  if (policy.draftSkippingReviewers.length === 0)
    return { ok: true, value: undefined };
  const { repo } = obs.opened;
  const read = await ghJson(
    [
      "api",
      "--paginate",
      "--slurp",
      `repos/${repo.slug}/issues/${candidate.drive.number}/timeline?per_page=100`,
    ],
    "the pull request's Ready timeline",
    repo.path,
    secondsLeft(bound),
    repo.slug,
  );
  if (!read.ok) return { ok: false, reason: read.failure.reason };
  if (!Array.isArray(read.value) || !read.value.every(Array.isArray))
    return {
      ok: false,
      reason: "the pull request's Ready timeline is not a list of pages",
    };
  return { ok: true, value: read.value.flat() };
}

async function readReviewSummary(
  obs: RepoObservation,
  candidate: CandidateFacts,
  bound: TickBound,
  io: MergeStageIo,
): Promise<EvidenceRead<SummaryReport>> {
  const { repo } = obs.opened;
  const { drive, facts } = candidate;
  try {
    const report = await heldTo(
      () =>
        io.summaryReport(drive.number, repo.slug, true, undefined, facts.head),
      bound,
    );
    const settled = settledReviewSummary(report);
    if (settled === null)
      return {
        ok: false,
        reason:
          report === null
            ? "the review summary findings did not read"
            : "the review summary has findings without a disposition; a new convergence round is required",
        read: report !== null,
      };
    return { ok: true, value: settled };
  } catch (error) {
    if (!bound.signal.aborted) throw error;
    return {
      ok: false,
      reason: "the deadline passed while reading review summary findings",
    };
  }
}

async function freshSnapshot(
  obs: RepoObservation,
  picked: DrivenPr[],
  bound: TickBound | undefined,
  io: MergeStageIo,
): Promise<MergeSnapshot | null> {
  const { repo, values, where } = obs.opened;
  const readStartedAt = currentMs();
  const snapshot = await io.readMergeFacts(
    repo.slug,
    picked.map((drive) => drive.number),
    timeout(bound),
    true,
  );
  if (!snapshot.ok) {
    reportMerge(obs, snapshot.failure.reason);
    return null;
  }
  const { config, defaultBranch: base, pulls } = snapshot.value;
  if (typeof config !== "string" || base?.name !== repo.defaultBranch) {
    reportMerge(obs, "fresh default branch policy could not be read");
    return null;
  }
  const fresh = readSection(config, where);
  if (!fresh.ok || !isDeepStrictEqual(fresh.value.values, values)) {
    reportMerge(
      obs,
      "default branch configuration changed or could not be read. The next tick reads it again",
    );
    return null;
  }
  const { prefix, enabled } = fresh.value.section.labels;
  const holdLabels = [`${prefix}hold`, `${prefix}merge-hold`];
  const { ciHoldLabel } = rulesOf(values);
  if (ciHoldLabel !== null) holdLabels.push(ciHoldLabel);
  return {
    readStartedAt,
    base,
    config,
    pulls,
    holdLabels,
    labelScope: fresh.value.section.labels,
    outcomeLabel: enabled ? `${prefix}auto-merged` : null,
  };
}

function candidateFacts(
  obs: RepoObservation,
  snapshot: MergeSnapshot,
  drive: DrivenPr,
): CandidateFacts | null {
  const certificate = certificateOf(drive);
  const facts = snapshot.pulls.get(drive.number);
  const pull = facts?.delegated;
  const listedHead = obs.forge.open.find(
    (pr) => pr.number === drive.number,
  )?.headRefOid;
  if (
    certificate === null ||
    facts === undefined ||
    pull?.open !== true ||
    !pull.closingComplete ||
    facts.head !== certificate.head ||
    listedHead !== certificate.head
  ) {
    reportMerge(
      obs,
      `PR #${drive.number} has no fresh evidence at the certified head`,
      { pr: drive.number },
    );
    return null;
  }
  if (!mergeWithinLabelScope(snapshot.labelScope, facts.labels)) {
    reportMerge(
      obs,
      `PR #${drive.number} no longer carries a dispatcher label`,
      { pr: drive.number },
    );
    return null;
  }
  return { drive, certificate, facts, pull };
}

export function mergeWithinLabelScope(
  scope: LabelConfig,
  labels: readonly string[],
): boolean {
  return !scope.onlyLabeled || carriesSet(scope, labels);
}

async function admit(
  obs: RepoObservation,
  snapshot: MergeSnapshot,
  policy: MergePolicy,
  candidate: CandidateFacts,
  bound: TickBound,
  io: MergeStageIo,
): Promise<Admitted | null> {
  const { repo, values } = obs.opened;
  const { drive, certificate, facts, pull } = candidate;
  const { base, config, holdLabels } = snapshot;
  const compared = await io.mergeComparison(repo.slug, facts, base.head, bound);
  if (!compared.ok) {
    reportMerge(
      obs,
      `PR #${drive.number} has no complete comparison at the certified head. ${compared.reason}`,
      { pr: drive.number },
    );
    return null;
  }
  const comparison = compared.value;
  if (ended(bound)) return null;
  const tracked = await io.mergeItemFacts(
    obs.tracked,
    facts,
    values,
    repo.slug,
    bound?.signal,
  );
  if (!tracked.ok) {
    reportMerge(
      obs,
      `PR #${drive.number} tracker evidence did not read. ${tracked.failure.reason}`,
      { pr: drive.number },
    );
    return null;
  }
  const tracker = tracked.value;
  if (ended(bound)) return null;
  const automation =
    trustedEntryFor(facts.author, policy.trustedAutomation) === null
      ? undefined
      : await io.readAutomationFacts(
          repo.slug,
          drive.number,
          facts.head,
          base.head,
          timeout(bound),
          () => ended(bound),
        );
  if (ended(bound)) return null;
  const timeline = await readReviewTimeline(obs, candidate, policy, bound);
  if (!timeline.ok) {
    reportMerge(
      obs,
      `PR #${drive.number} Ready timeline evidence did not read. ${timeline.reason}`,
      { pr: drive.number },
    );
    return null;
  }
  const admitted = evaluateMergePolicy(policy, {
    facts: { ...facts, base: pull.branch },
    defaultBranch: base.name,
    listedHead: certificate.head,
    certificate,
    killed: false,
    holdLabels,
    tracker,
    files: comparison.files,
    commits: comparison.commits,
    ...(comparison.overlay?.before === config
      ? { overlay: comparison.overlay }
      : {}),
    changedLines: comparison.changedLines,
    ...(automation === undefined ? {} : { automation }),
    ...(timeline.value === undefined ? {} : { reviewTimeline: timeline.value }),
  });
  if (!admitted.ok) {
    const detail = `PR #${drive.number} waits for a person. ${admitted.failure.reason}`;
    // Evidence that did not read is a failed read, not the policy's refusal.
    reportPolicyRefusal(
      obs,
      drive.number,
      detail,
      !admitted.failure.code.endsWith("-unreadable"),
    );
    return null;
  }
  const check = reviewerCheckAtCertificate(
    facts,
    policy,
    admitted.value,
    certificate,
  );
  if (check === null) {
    reportMerge(
      obs,
      `PR #${drive.number} reviewer evidence is not an ordered successful attempt completed before the drive converged; a new convergence round is required`,
      { pr: drive.number },
    );
    return null;
  }
  const summary = await readReviewSummary(obs, candidate, bound, io);
  if (!summary.ok) {
    const detail = `PR #${drive.number} waits for a person. ${summary.reason}`;
    reportPolicyRefusal(obs, drive.number, detail, summary.read === true);
    return null;
  }
  return {
    grant: admitted.value,
    tracker,
    workflowChanges: changesWorkflowFiles(comparison.files),
    review: {
      check,
      summary: summary.value,
      ...(timeline.value === undefined ? {} : { timeline: timeline.value }),
    },
  };
}

async function verifyMutableEvidence(
  obs: RepoObservation,
  candidate: CandidateFacts,
  admitted: Admitted,
  policy: MergePolicy,
  bound: TickBound,
  io: MergeStageIo,
): Promise<string | null> {
  const { repo, values } = obs.opened;
  const { drive, certificate } = candidate;
  const { tracker, review } = admitted;
  const login = obs.forge.login;
  if (login === null) return "the drive ledger identity could not be verified";
  const ledgerRead = () =>
    readLedgerSnapshot(String(drive.number), login, repo.slug, bound.signal);
  const trackerRead = () =>
    io.mergeItemFacts(
      obs.tracked,
      candidate.facts,
      values,
      repo.slug,
      bound.signal,
    );
  try {
    const [current, reread, summary, timeline] = await heldTo(
      () =>
        Promise.all([
          trackerRead(),
          ledgerRead(),
          readReviewSummary(obs, candidate, bound, io),
          readReviewTimeline(obs, candidate, policy, bound),
        ]),
      bound,
    );
    if (!current.ok) return current.failure.reason;
    if (!isDeepStrictEqual(current.value, tracker))
      return "the linked tracker labels, size or workflow state changed";
    if (!summary.ok) return summary.reason;
    if (!timeline.ok) return timeline.reason;
    if (!reviewDispositionsMatch(review, summary.value, timeline.value))
      return "the review evidence or its dispositions changed; a new convergence round is required";
    if (typeof reread === "string") return reread;
    const parsed = reread.canonical?.parsed;
    if (parsed?.kind !== "ledger")
      return "the convergence certificate is missing";
    const ledger = parsed.ledger;
    const matches = isDeepStrictEqual(
      [
        ledger.verifiedSha,
        ledger.generation,
        ledger.round,
        ledger.driver.state,
        ledger.driver.exit,
        ledger.driver.heartbeat,
      ],
      [
        certificate.head,
        certificate.generation,
        certificate.round,
        "stopped",
        DRIVE_EXIT.CONVERGED,
        certificate.at,
      ],
    );
    return matches ? null : "the convergence certificate changed";
  } catch (error) {
    if (!bound.signal.aborted) throw error;
    return "the deadline passed while verifying tracker and drive evidence";
  }
}

function auditIo(context: TickContext, obs: RepoObservation, bound: TickBound) {
  return {
    comments: context.reads.comments,
    login: obs.forge.login,
    bound,
    unread: (pr: number, reason: string) =>
      reportMerge(obs, `PR #${pr} merge audit still pending. ${reason}`, {
        pr,
      }),
  };
}

async function sendMerge(
  context: TickContext,
  obs: RepoObservation,
  snapshot: Pick<MergeSnapshot, "base" | "outcomeLabel" | "readStartedAt">,
  policy: MergePolicy & { mode: "merge" },
  candidate: CandidateFacts,
  admitted: Admitted,
  bound: TickBound,
  io: MergeStageIo,
): Promise<"stale" | "settled"> {
  const { repo } = obs.opened;
  const { drive, facts, pull } = candidate;
  const { grant, workflowChanges } = admitted;
  const intent: { value: ReturnType<typeof armMergeVerification> } = {
    value: null,
  };
  const target = {
    pr: drive.number,
    nodeId: pull.id,
    head: grant.head,
    method: grant.method,
    base: snapshot.base,
    labels: facts.labels,
    body: pull.body,
    checks: facts.checks,
    closing: pull.closing,
    workflowChanges,
  };
  const merged = await io.mergeAtCertifiedHead(
    repo,
    policy.identity,
    target,
    bound,
    {
      admissionReadStartedAt: snapshot.readStartedAt,
      verifyEvidence: (signal) =>
        verifyMutableEvidence(
          obs,
          candidate,
          admitted,
          policy,
          { ...bound, signal },
          io,
        ),
      recordIntent(app) {
        if (ended(bound)) return false;
        const stop = hostStop();
        if (stop !== null) {
          reportMerge(obs, stop.reason, { ok: stop.read });
          return false;
        }
        intent.value = armMergeVerification(
          repo.slug,
          drive.number,
          app,
          grant,
          snapshot.base,
          snapshot.outcomeLabel,
        );
        return intent.value !== null;
      },
    },
  );
  if (!merged.ok)
    return reportFailedMerge(obs, drive, grant, intent.value, merged);
  if (intent.value === null) return "settled";
  await recordMergeSuccess(
    repo.slug,
    intent.value,
    auditIo(context, obs, bound),
  );
  reportMerge(
    obs,
    `PR #${drive.number} merged at certified head ${grant.head} under class ${grant.className}`,
    { pr: drive.number, ok: true },
  );
  return "settled";
}

function reportFailedMerge(
  obs: RepoObservation,
  drive: DrivenPr,
  grant: MergeAdmission,
  intent: ReturnType<typeof armMergeVerification>,
  merged: Extract<CertifiedMergeOutcome, { ok: false }>,
): SendResult {
  const { repo } = obs.opened;
  if (merged.stage === "verify") {
    pauseUnverifiedMerge(
      obs,
      { number: drive.number, url: drive.url, head: grant.head },
      merged.failure,
      intent,
    );
    return "settled";
  }
  if (merged.stage === "stale") {
    if (intent !== null)
      recordMergeRefusal(repo.slug, intent, merged.failure.reason);
    return "stale";
  }
  if (
    intent !== null &&
    merged.stage === "merge" &&
    merged.failure.sent !== true &&
    [
      "unauthorized",
      "not-found",
      "rate-limited",
      "too-costly",
      "unreachable",
    ].includes(merged.failure.code)
  )
    recordMergeRefusal(repo.slug, intent, merged.failure.reason);
  reportMerge(
    obs,
    `PR #${drive.number} merge refused. ${merged.failure.reason}`,
    { pr: drive.number },
  );
  if (merged.failure.code === "unauthorized")
    needsPerson(obs, drive, merged.failure.reason, grant.head);
  return "settled";
}

function pauseUnverifiedMerge(
  obs: RepoObservation,
  target: { number: number; url: string; head: string },
  failure: OutboundFailure,
  intent: ReturnType<typeof armMergeVerification>,
): void {
  const { repo } = obs.opened;
  const { action, stopped } = mergeVerificationNeed(
    repo.slug,
    target.number,
    target.url,
    target.head,
    failure.reason,
  );
  obs.opened.report.actions.push(action);
  if (intent !== null)
    recordMergeMismatch(
      repo.slug,
      intent,
      failure.reason,
      stopped,
      failure.cause,
    );
  reportMerge(
    obs,
    `PR #${target.number} merge verification failed. ${action.reason}`,
    { pr: target.number },
  );
}

function pickedDrives(obs: RepoObservation, tick: number): DrivenPr[] {
  const candidates = obs.drives
    .filter((drive) => {
      const cert = certificateOf(drive);
      return (
        cert !== null &&
        candidate(obs, drive) &&
        !previouslyAttempted(obs.opened.repo.slug, drive.number, cert.head)
      );
    })
    .sort((a, b) => a.number - b.number);
  if (candidates.length === 0) return [];
  const offset = tick % candidates.length;
  return [...candidates.slice(offset), ...candidates.slice(0, offset)].slice(
    0,
    10,
  );
}

function mergeBound(context: TickContext): TickBound {
  const tick = tickBound(context);
  // Leave room for a fresh admission when the first becomes stale.
  const deadline = Math.min(tick?.deadline ?? Infinity, currentMs() + 120_000);
  const local = AbortSignal.timeout(Math.max(0, deadline - currentMs()));
  return {
    deadline,
    signal: tick === undefined ? local : AbortSignal.any([tick.signal, local]),
  };
}

/** New merges belong to the drive's rearm stage; outstanding outcomes also reconcile with follow-up work. */
export function mergeStageSelection(stages: ReadonlySet<string>): {
  merge: boolean;
  reconcile: boolean;
} {
  const merge = stages.has("rearm");
  return { merge, reconcile: merge || stages.has("followup") };
}

function reportRecoveredVerification(obs: RepoObservation): boolean {
  const recovery = recoverMergeVerification(obs.opened.repo.slug);
  if (recovery === null) return false;
  if (recovery.action !== undefined)
    obs.opened.report.actions.push(recovery.action);
  reportMerge(obs, recovery.detail);
  return true;
}

/** Apply at most one merge per repository per tick. The ordinary follow-up observes it on the next tick. */
export async function applyDelegatedMerge(
  context: TickContext,
  obs: RepoObservation,
  io: MergeStageIo = MERGE_STAGE_IO,
): Promise<void> {
  const { opened, forge } = obs;
  if (context.apply === null || !opened.owner) return;
  // Recovery and the journal's audits are owed by merges already sent, so they
  // run before the mode is read, write as they do in `merge` mode, and are
  // never marked as a shadow's.
  if (reportRecoveredVerification(obs) || !opened.listed || !forge.ok) return;
  const selected = mergeStageSelection(opened.stages);
  if (!selected.reconcile) return;
  const tick = context.apply.tick ?? 0;
  const bound = mergeBound(context);
  if (ended(bound)) return;
  await settleMergeJournal(
    opened.repo.slug,
    auditIo(context, obs, bound),
    tick,
  );
  if (!selected.merge || ended(bound)) return;
  const policy = parseMergePolicy(opened.values);
  if (!policy.ok) {
    reportMerge(obs, policy.failure.reason);
    return;
  }
  if (policy.value === null) return;
  const from = opened.report.records.length;
  try {
    await mergeOne(context, obs, policy.value, bound, io);
  } finally {
    if (policy.value.mode === "shadow")
      markShadow(opened.report.records, from, opened.repo.slug);
  }
}

/** The host's stop, then the first candidate the policy admits; in shadow mode, recorded where it would merge. */
async function mergeOne(
  context: TickContext,
  obs: RepoObservation,
  policy: MergePolicy,
  bound: TickBound,
  io: MergeStageIo,
): Promise<void> {
  const stop = hostStop();
  if (stop !== null) {
    reportMerge(obs, stop.reason, { ok: stop.read });
    return;
  }
  const picked = pickedDrives(obs, context.apply?.tick ?? 0);
  if (picked.length === 0) return;
  await tryCandidates(context, obs, picked, policy, bound, io);
}

/** Send the admitted merge; a shadow records what the merge would have done instead. */
async function sendAdmitted(
  context: TickContext,
  obs: RepoObservation,
  policy: MergePolicy,
  attempt: TimedAdmission<ReturnType<typeof timedAdmission>["evidence"]>,
  bound: TickBound,
  io: MergeStageIo,
): Promise<SendResult> {
  const { candidate, admitted, base, outcomeLabel } = attempt.evidence;
  const { readStartedAt } = attempt;
  if (policy.mode === "merge")
    return sendMerge(
      context,
      obs,
      { base, outcomeLabel, readStartedAt },
      policy,
      candidate,
      admitted,
      bound,
      io,
    );
  const { grant, workflowChanges } = admitted;
  const verdict = await shadowVerdict(
    obs.opened.repo,
    policy.identity,
    { pr: candidate.drive.number, grant, workflowChanges, readStartedAt },
    bound,
    io.checkMergeAuthority,
  );
  if (verdict === null) return "stale";
  const { detail, ok, failure } = verdict;
  reportMerge(obs, detail, { pr: candidate.drive.number, ok, failure });
  return "settled";
}

async function tryCandidates(
  context: TickContext,
  obs: RepoObservation,
  picked: DrivenPr[],
  policy: MergePolicy,
  bound: TickBound,
  io: MergeStageIo,
): Promise<void> {
  const snapshot = await freshSnapshot(obs, picked, bound, io);
  if (snapshot === null) return;
  for (const drive of picked) {
    if (ended(bound)) return;
    const candidate = candidateFacts(obs, snapshot, drive);
    if (candidate === null) continue;
    const admitted = await admit(obs, snapshot, policy, candidate, bound, io);
    if (admitted === null || ended(bound)) continue;
    const sent = await sendWithFreshAdmission(
      timedAdmission(snapshot, candidate, admitted),
      (attempt) => sendAdmitted(context, obs, policy, attempt, bound, io),
      async () => {
        if (ended(bound)) return null;
        const fresh = await freshSnapshot(obs, [drive], bound, io);
        if (fresh === null || ended(bound)) return null;
        const refreshed = candidateFacts(obs, fresh, drive);
        if (refreshed === null) return null;
        const decision = await admit(obs, fresh, policy, refreshed, bound, io);
        return decision === null || ended(bound)
          ? null
          : timedAdmission(fresh, refreshed, decision);
      },
    );
    if (sent !== "settled") {
      const detail = {
        changed: "admission evidence changed on refresh",
        unavailable: "expired admission could not be refreshed",
        stale: "merge admission expired again",
      }[sent];
      reportMerge(obs, `PR #${drive.number} ${detail}`, { pr: drive.number });
    }
    return;
  }
}

function timedAdmission(
  { readStartedAt, config, base, outcomeLabel }: MergeSnapshot,
  candidate: CandidateFacts,
  admitted: Admitted,
) {
  return {
    readStartedAt,
    evidence: { config, base, outcomeLabel, candidate, admitted },
  };
}

interface TimedAdmission<Evidence> {
  readStartedAt: number;
  evidence: Evidence;
}

type SendResult = "settled" | "stale";

/** Repeat an expired admission once, and only send when the re-read agrees. */
export async function sendWithFreshAdmission<Evidence>(
  first: TimedAdmission<Evidence>,
  send: (admission: TimedAdmission<Evidence>) => Promise<SendResult>,
  refresh: () => Promise<TimedAdmission<Evidence> | null>,
): Promise<SendResult | "changed" | "unavailable"> {
  if ((await send(first)) !== "stale") return "settled";
  const fresh = await refresh();
  if (fresh === null) return "unavailable";
  if (!isDeepStrictEqual(first.evidence, fresh.evidence)) return "changed";
  return send(fresh);
}
