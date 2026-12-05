/** The owner tick's delegated merge, under the same act lock as its launches. */
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import { jigHome } from "../../shared/config-layers.ts";
import { readHostLocalFile } from "../../shared/host-local-file.ts";
import { currentMs, parseMs } from "../../shared/time.ts";
import { readLedgerSnapshot } from "../../skills/drive-pr/scripts/lib/state/ledger-forge.ts";
import { readMergeFacts } from "../../skills/drive-pr/scripts/lib/merge-facts.ts";
import type { ForgeFacts } from "../../skills/drive-pr/scripts/lib/merge-ready.ts";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { readAutomationFacts } from "../../skills/drive-pr/scripts/lib/trusted-automation-read.ts";
import { trustedEntryFor } from "../../skills/drive-pr/scripts/lib/trusted-automation.ts";
import { rulesOf } from "./board.ts";
import { editLabels, pullStateLabels } from "./forge.ts";
import { isNeed } from "./line.ts";
import { mergeComparison, mergeItemFacts } from "./merge-evidence.ts";
import {
  hasMergeEvidence,
  previouslyAttempted,
  recordMergeIntent,
  recordMergeSuccess,
  recordMergeRefusal,
  settleMergeJournal,
} from "./merge-journal.ts";
import {
  evaluateMergePolicy,
  parseMergePolicy,
  type MergeAdmission,
  type MergeCertificate,
  type MergePolicy,
} from "./merge-policy.ts";
import { mergeAtCertifiedHead } from "./merge-transport.ts";
import { mergeRefusalNotice } from "./notices.ts";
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

function pauseReason(): string | null {
  const local = readHostLocalFile(join(jigHome(), "merge.pause"));
  if (!local.ok) return local.failure.reason;
  return local.value === null ? null : "host-local merge.pause is present";
}

function reportMerge(obs: RepoObservation, detail: string, ok = false): void {
  obs.opened.report.records.push({
    record: "forge",
    source: `delegated merge at ${obs.opened.repo.slug}`,
    detail,
    ok,
  });
}

function certificateOf(drive: DrivenPr): { head: string; at: string } | null {
  const { verifiedSha, heartbeat, exit } = drive.evidence;
  return drive.class === "done" &&
    drive.running !== true &&
    exit === DRIVE_EXIT.CONVERGED &&
    typeof verifiedSha === "string" &&
    /^[0-9a-f]{40}$/.test(verifiedSha) &&
    typeof heartbeat === "string" &&
    Number.isFinite(parseMs(heartbeat))
    ? { head: verifiedSha, at: heartbeat }
    : null;
}

/** Check the tick's own holds, needs and pending launches before reading the forge again. */
function candidate(obs: RepoObservation, drive: DrivenPr): boolean {
  return (
    certificateOf(drive) !== null &&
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
): void {
  const slug = obs.opened.repo.slug;
  obs.opened.report.actions.push({
    stage: "notify",
    target: `PR #${drive.number}`,
    record: "forge",
    cause: "needs-person",
    reason,
    evidence: { head: String(drive.evidence.verifiedSha ?? "") },
    notice: mergeRefusalNotice(slug, drive.number, drive.url, reason),
  });
}

function timeout(bound: TickBound | undefined): number {
  return Math.min(secondsLeft(bound) ?? 30, 30);
}

async function correctOutcomeLabels(
  obs: RepoObservation,
  tick: number,
  bound: TickBound | undefined,
): Promise<void> {
  const { repo, section } = obs.opened;
  if (!section.labels.enabled) return;
  const label = `${section.labels.prefix}auto-merged`;
  const stamped = [...obs.forge.open, ...obs.forge.merged].filter(
    (pr) =>
      pr.labels?.includes(label) && !hasMergeEvidence(repo.slug, pr.number),
  );
  if (stamped.length === 0) return;
  const offset = tick % stamped.length;
  const picked = [...stamped.slice(offset), ...stamped.slice(0, offset)].slice(
    0,
    10,
  );
  for (const pr of picked) {
    if (ended(bound)) return;
    const fresh = await pullStateLabels(
      repo.slug,
      pr.number,
      secondsLeft(bound),
    );
    if (!fresh.ok) {
      reportMerge(
        obs,
        `PR #${pr.number} outcome label could not be checked. ${fresh.failure.reason}`,
      );
      continue;
    }
    if (!fresh.value.labels.includes(label) || ended(bound)) continue;
    const corrected = await editLabels(
      repo.slug,
      pr.number,
      [],
      [label],
      secondsLeft(bound),
    );
    if (!corrected.ok)
      reportMerge(
        obs,
        `PR #${pr.number} outcome label could not be corrected. ${corrected.failure.reason}`,
      );
  }
}

interface MergeSnapshot {
  base: { name: string; head: string };
  config: string;
  pulls: ReadonlyMap<number, ForgeFacts>;
  holdLabels: string[];
  outcomeLabel: string | null;
}

type CandidateFacts = {
  drive: DrivenPr;
  certificate: MergeCertificate;
  facts: ForgeFacts;
  pull: NonNullable<ForgeFacts["delegated"]>;
};

type TrackerFacts = { labels: string[]; size: string | null } | null;

interface Admitted {
  grant: MergeAdmission;
  tracker: TrackerFacts;
}

async function freshSnapshot(
  obs: RepoObservation,
  picked: DrivenPr[],
  bound: TickBound | undefined,
): Promise<MergeSnapshot | null> {
  const { repo, values, where } = obs.opened;
  const snapshot = await readMergeFacts(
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
    base,
    config,
    pulls,
    holdLabels,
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
    );
    return null;
  }
  return { drive, certificate, facts, pull };
}

async function admit(
  obs: RepoObservation,
  snapshot: MergeSnapshot,
  policy: MergePolicy,
  candidate: CandidateFacts,
  bound: TickBound | undefined,
): Promise<Admitted | null> {
  const { repo, values } = obs.opened;
  const { drive, certificate, facts, pull } = candidate;
  const { base, config, holdLabels } = snapshot;
  const compared = await mergeComparison(repo.slug, facts, base.head, bound);
  if (!compared.ok) {
    reportMerge(
      obs,
      `PR #${drive.number} has no complete comparison at the certified head. ${compared.reason}`,
    );
    return null;
  }
  const comparison = compared.value;
  if (ended(bound)) return null;
  const tracked = await mergeItemFacts(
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
    );
    return null;
  }
  const tracker = tracked.value;
  if (ended(bound)) return null;
  const automation =
    trustedEntryFor(facts.author, policy.trustedAutomation) === null
      ? undefined
      : await readAutomationFacts(
          repo.slug,
          drive.number,
          facts.head,
          base.head,
          timeout(bound),
          () => ended(bound),
        );
  if (ended(bound)) return null;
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
  });
  if (!admitted.ok) {
    reportMerge(
      obs,
      `PR #${drive.number} waits for a person. ${admitted.failure.reason}`,
      true,
    );
    return null;
  }
  return { grant: admitted.value, tracker };
}

async function verifyMutableEvidence(
  obs: RepoObservation,
  candidate: CandidateFacts,
  tracker: TrackerFacts,
  bound: TickBound,
): Promise<string | null> {
  const { repo, values } = obs.opened;
  const { drive, certificate, facts } = candidate;
  const login = obs.forge.login;
  if (login === null) return "the drive ledger identity could not be verified";
  const ledgerRead = () =>
    readLedgerSnapshot(String(drive.number), login, repo.slug, bound.signal);
  const trackerRead = () =>
    mergeItemFacts(obs.tracked, facts, values, repo.slug, bound.signal);
  try {
    const [current, reread] = await heldTo(
      () => Promise.all([trackerRead(), ledgerRead()]),
      bound,
    );
    if (!current.ok) return current.failure.reason;
    if (!isDeepStrictEqual(current.value, tracker))
      return "the linked tracker labels or size changed";
    if (typeof reread === "string") return reread;
    const parsed = reread.canonical?.parsed;
    if (parsed?.kind !== "ledger")
      return "the convergence certificate is missing";
    const ledger = parsed.ledger;
    const matches = isDeepStrictEqual(
      [
        ledger.verifiedSha,
        ledger.generation,
        ledger.driver.state,
        ledger.driver.exit,
        ledger.driver.heartbeat,
      ],
      [
        certificate.head,
        drive.evidence.generation,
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
      reportMerge(obs, `PR #${pr} merge audit still pending. ${reason}`),
  };
}

async function sendMerge(
  context: TickContext,
  obs: RepoObservation,
  snapshot: MergeSnapshot,
  policy: MergePolicy,
  candidate: CandidateFacts,
  admitted: Admitted,
  bound: TickBound,
): Promise<void> {
  const { repo } = obs.opened;
  const { drive, facts, pull } = candidate;
  const { grant, tracker } = admitted;
  const intent: { value: ReturnType<typeof recordMergeIntent> } = {
    value: null,
  };
  const merged = await mergeAtCertifiedHead(
    repo,
    policy.identity,
    {
      pr: drive.number,
      nodeId: pull.id,
      head: grant.head,
      method: grant.method,
      base: snapshot.base,
      labels: facts.labels,
      body: pull.body,
      checks: facts.checks,
      closing: pull.closing,
    },
    bound,
    {
      verifyEvidence: (signal) =>
        verifyMutableEvidence(obs, candidate, tracker, { ...bound, signal }),
      recordIntent(app) {
        if (ended(bound)) return false;
        const stop = pauseReason();
        if (stop !== null) {
          reportMerge(obs, stop, true);
          return false;
        }
        intent.value = recordMergeIntent(
          repo.slug,
          drive.number,
          app,
          grant,
          snapshot.outcomeLabel,
        );
        return intent.value !== null;
      },
    },
  );
  if (!merged.ok) {
    if (
      intent.value !== null &&
      merged.failure.sent !== true &&
      ["unauthorized", "not-found", "rate-limited", "too-costly"].includes(
        merged.failure.code,
      )
    )
      recordMergeRefusal(repo.slug, intent.value, merged.failure.reason);
    reportMerge(
      obs,
      `PR #${drive.number} merge refused. ${merged.failure.reason}`,
    );
    if (merged.failure.code === "unauthorized")
      needsPerson(obs, drive, merged.failure.reason);
    return;
  }
  if (intent.value === null) return;
  await recordMergeSuccess(
    repo.slug,
    intent.value,
    auditIo(context, obs, bound),
  );
  reportMerge(
    obs,
    `PR #${drive.number} merged at certified head ${grant.head} under class ${grant.className}`,
    true,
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
  const deadline = Math.min(tick?.deadline ?? Infinity, currentMs() + 60_000);
  const local = AbortSignal.timeout(Math.max(0, deadline - currentMs()));
  return {
    deadline,
    signal: tick === undefined ? local : AbortSignal.any([tick.signal, local]),
  };
}

/** Apply at most one merge per repository per tick. The ordinary follow-up observes it on the next tick. */
export async function applyDelegatedMerge(
  context: TickContext,
  obs: RepoObservation,
): Promise<void> {
  const { opened, forge } = obs;
  if (context.apply === null || !opened.owner || !opened.listed || !forge.ok)
    return;
  const tick = context.apply.tick ?? 0;
  const bound = mergeBound(context);
  if (ended(bound)) return;
  await settleMergeJournal(
    opened.repo.slug,
    auditIo(context, obs, bound),
    tick,
  );
  await correctOutcomeLabels(obs, tick, bound);
  if (ended(bound)) return;
  const policy = parseMergePolicy(opened.values);
  if (!policy.ok) {
    reportMerge(obs, policy.failure.reason);
    return;
  }
  if (policy.value === null) return;
  const stop = pauseReason();
  if (stop !== null) {
    reportMerge(obs, stop, true);
    return;
  }
  const picked = pickedDrives(obs, tick);
  if (picked.length === 0) return;
  await tryCandidates(context, obs, picked, policy.value, bound);
}

async function tryCandidates(
  context: TickContext,
  obs: RepoObservation,
  picked: DrivenPr[],
  policy: MergePolicy,
  bound: TickBound,
): Promise<void> {
  const snapshot = await freshSnapshot(obs, picked, bound);
  if (snapshot === null) return;
  for (const drive of picked) {
    if (ended(bound)) return;
    const candidate = candidateFacts(obs, snapshot, drive);
    if (candidate === null) continue;
    const admitted = await admit(obs, snapshot, policy, candidate, bound);
    if (admitted === null || ended(bound)) continue;
    await sendMerge(context, obs, snapshot, policy, candidate, admitted, bound);
    return;
  }
}
