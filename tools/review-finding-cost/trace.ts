/**
 * Trace findings by change, revision, and stable cause through verification,
 * disposition, fixes, and later rounds. Deduplicates reraises, moved anchors,
 * and repeated evidence, surfaces missing events and shared fixes without
 * double counting, and keeps author dispositions strictly separate from
 * independent grading verdicts.
 */
import { parseMs } from "../../plugin/shared/time.ts";
import {
  type Anchor,
  type ChangeRecord,
  type Disposition,
  type EvidenceDataset,
  type EvidenceItem,
  type EventKind,
  type FindingAppearance,
  type IndependentVerdict,
  type LifecycleEvent,
  type MissingEventNote,
  normalizeCause,
  type PatchVerdict,
  type ReviewerRunRecord,
  type SampleKind,
} from "./evidence.ts";
import type { Severity } from "./protocol.ts";

export type IndependentStatus =
  | "confirmed"
  | "refuted"
  | "disputed"
  | "unknown"
  | "ungraded";

export interface TracedFinding {
  key: string;
  changeId: string;
  sample: SampleKind;
  cause: string;
  normalizedCause: string;
  reviewers: string[];
  severity: Severity;
  observedSeverity: Severity;
  firstRevision: string;
  firstRound: number;
  revisions: string[];
  rounds: number[];
  appearances: FindingAppearance[];
  appearanceCount: number;
  reraiseCount: number;
  anchors: Anchor[];
  anchorMoved: boolean;
  uniqueEvidence: EvidenceItem[];
  repeatedEvidenceCount: number;
  hasSupportingEvidence: boolean;
  hasProofGap: boolean;
  proposedActionablePatch: boolean;
  actionablePatchHadProofGap: boolean;
  events: LifecycleEvent[];
  sharedEventIds: string[];
  sharedFixIds: string[];
  disposition: Disposition;
  authorDispositions: Disposition[];
  independentStatus: IndependentStatus;
  patchVerdict: PatchVerdict;
  verdict: IndependentVerdict | null;
  isUnnecessaryChange: boolean;
  attributableExtraRoundEventIds: string[];
  missingEvents: string[];
}

export interface OrphanEvent {
  changeId: string;
  eventId: string;
  kind: EventKind;
  unknownFindingIds: string[];
}

export interface TracedChange {
  id: string;
  sample: SampleKind;
  controlLabel?: string;
  findings: TracedFinding[];
  reviewerRuns: ReviewerRunRecord[];
  uniqueEvents: LifecycleEvent[];
  orphanEvents: OrphanEvent[];
  missingEvents: string[];
}

export interface TraceResult {
  findings: TracedFinding[];
  changes: TracedChange[];
  orphanEvents: OrphanEvent[];
  orphanVerdicts: IndependentVerdict[];
  missingEventNotes: MissingEventNote[];
}

const SEVERITY_RANK: Record<Severity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};

function compareChronological(
  a: { round: number; at: string; id: string },
  b: { round: number; at: string; id: string },
): number {
  if (a.round !== b.round) return a.round - b.round;
  const msDiff = parseMs(a.at) - parseMs(b.at);
  return msDiff !== 0 ? msDiff : a.id.localeCompare(b.id);
}

function highestSeverity(appearances: FindingAppearance[]): Severity {
  let best: Severity = "low";
  for (const app of appearances) {
    if (SEVERITY_RANK[app.severity] > SEVERITY_RANK[best]) best = app.severity;
  }
  return best;
}

function evidenceHasSupport(items: EvidenceItem[]): boolean {
  return items.some((e) => e.kind !== "assertion-only" && !e.hasProofGap);
}

function anyActionablePatchHadProofGap(
  appearances: FindingAppearance[],
): boolean {
  const cumulativeEvidence: EvidenceItem[] = [];
  for (const app of appearances) {
    cumulativeEvidence.push(...app.evidence);
    if (app.presentation !== "actionable-patch" && !app.proposedPatch) {
      continue;
    }
    if (app.proofGap || !evidenceHasSupport(cumulativeEvidence)) {
      return true;
    }
  }
  return false;
}

function deduplicateEvidence(appearances: FindingAppearance[]): {
  uniqueEvidence: EvidenceItem[];
  repeatedEvidenceCount: number;
} {
  const seenIds = new Set<string>();
  const seenContent = new Set<string>();
  const uniqueEvidence: EvidenceItem[] = [];
  let totalSeen = 0;

  for (const app of appearances) {
    for (const item of app.evidence) {
      totalSeen++;
      const contentKey = `${item.kind}::${item.summary.trim().toLowerCase()}`;
      if (seenIds.has(item.id) || seenContent.has(contentKey)) continue;
      seenIds.add(item.id);
      seenContent.add(contentKey);
      uniqueEvidence.push(item);
    }
  }
  return {
    uniqueEvidence,
    repeatedEvidenceCount: totalSeen - uniqueEvidence.length,
  };
}

function deduplicateAnchors(appearances: FindingAppearance[]): Anchor[] {
  const seen = new Set<string>();
  const anchors: Anchor[] = [];
  for (const app of appearances) {
    const key = `${app.anchor.path}:${app.anchor.line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    anchors.push(app.anchor);
  }
  return anchors;
}

function groupAppearances(change: ChangeRecord) {
  const sorted = [...change.findings].sort(compareChronological);
  const grouped = new Map<string, FindingAppearance[]>();
  const findingIdToKey = new Map<string, string>();
  for (const app of sorted) {
    const key = `${change.id}::${normalizeCause(app.cause)}`;
    const list = grouped.get(key) ?? [];
    list.push(app);
    grouped.set(key, list);
    findingIdToKey.set(app.id, key);
  }
  return { grouped, findingIdToKey };
}

function linkEvents(change: ChangeRecord, findingIdToKey: Map<string, string>) {
  const sortedEvents = [...change.events].sort(compareChronological);
  const eventsByKey = new Map<string, LifecycleEvent[]>();
  const eventDistinctKeys = new Map<string, Set<string>>();
  const orphanEvents: OrphanEvent[] = [];

  for (const event of sortedEvents) {
    const distinctKeys = new Set<string>();
    const unknownIds: string[] = [];
    for (const fid of event.findingIds) {
      const key = findingIdToKey.get(fid);
      if (key === undefined) unknownIds.push(fid);
      else distinctKeys.add(key);
    }
    if (unknownIds.length > 0) {
      orphanEvents.push({
        changeId: change.id,
        eventId: event.id,
        kind: event.kind,
        unknownFindingIds: unknownIds,
      });
    }
    eventDistinctKeys.set(event.id, distinctKeys);
    for (const key of distinctKeys) {
      const list = eventsByKey.get(key) ?? [];
      list.push(event);
      eventsByKey.set(key, list);
    }
  }
  return { sortedEvents, eventsByKey, eventDistinctKeys, orphanEvents };
}

function detectFindingMissingEvents(
  events: LifecycleEvent[],
  disposition: Disposition,
  authorDispositions: Disposition[],
  verdict: IndependentVerdict | null,
  normCause: string,
  changeNotes: MissingEventNote[],
): string[] {
  const missing: string[] = [];
  const hasFix = events.some((e) => e.kind === "fix");
  const hasVer = events.some((e) => e.kind === "verification");
  const settledWithoutMoot =
    disposition !== "unresolved" && disposition !== "moot";

  if (!hasVer && (hasFix || settledWithoutMoot)) {
    missing.push("missing verification event before disposition/fix");
  }
  if (authorDispositions.length === 0)
    missing.push("missing disposition event");
  if (disposition === "addressed" && !hasFix) {
    missing.push("addressed disposition without fix event");
  }
  if (verdict === null) missing.push("missing independent grading verdict");
  for (const note of changeNotes) {
    if (note.cause !== undefined && normalizeCause(note.cause) === normCause) {
      missing.push(`reported missing ${note.expectedKind}: ${note.reason}`);
    }
  }
  return missing;
}

function detectUnnecessaryChange(
  events: LifecycleEvent[],
  disposition: Disposition,
  independentStatus: IndependentStatus,
  patchVerdict: PatchVerdict,
): boolean {
  const hasFix = events.some((e) => e.kind === "fix");
  const hasRevert = events.some((e) => e.kind === "revert-or-undo");
  const flagged = events.some((e) => e.unnecessaryChange);
  const hasCodeChange =
    hasFix || hasRevert || disposition === "addressed" || flagged;
  if (!hasCodeChange) return false;
  return (
    independentStatus === "refuted" ||
    patchVerdict === "unnecessary" ||
    patchVerdict === "harmful" ||
    hasRevert ||
    flagged
  );
}

function buildTracedFinding(
  change: ChangeRecord,
  key: string,
  appearances: FindingAppearance[],
  events: LifecycleEvent[],
  eventDistinctKeys: Map<string, Set<string>>,
  verdict: IndependentVerdict | null,
  changeNotes: MissingEventNote[],
): TracedFinding {
  const first = appearances[0] as FindingAppearance;
  const latest = appearances[appearances.length - 1] as FindingAppearance;
  const norm = normalizeCause(first.cause);
  const anchors = deduplicateAnchors(appearances);
  const { uniqueEvidence, repeatedEvidenceCount } =
    deduplicateEvidence(appearances);
  const hasSupportingEvidence = evidenceHasSupport(uniqueEvidence);

  const isShared = (e: LifecycleEvent) =>
    (eventDistinctKeys.get(e.id)?.size ?? 0) > 1;
  const sharedEventIds = events.filter(isShared).map((e) => e.id);
  const sharedFixIds = events
    .filter(
      (e) => (e.kind === "fix" || e.kind === "revert-or-undo") && isShared(e),
    )
    .map((e) => e.id);

  const authorDispositions: Disposition[] = events
    .filter(
      (e): e is LifecycleEvent & { disposition: Disposition } =>
        e.kind === "disposition" && e.disposition !== undefined,
    )
    .map((e) => e.disposition);
  const disposition: Disposition =
    authorDispositions[authorDispositions.length - 1] ?? "unresolved";
  const independentStatus: IndependentStatus =
    verdict?.diagnosisVerdict ?? "ungraded";
  const patchVerdict: PatchVerdict = verdict?.patchVerdict ?? "unknown";
  const observedSeverity = highestSeverity(appearances);

  return {
    key,
    changeId: change.id,
    sample: change.sample,
    cause: first.cause.trim(),
    normalizedCause: norm,
    reviewers: [...new Set(appearances.map((a) => a.reviewer))],
    severity: verdict?.gradedSeverity ?? observedSeverity,
    observedSeverity,
    firstRevision: first.revision,
    firstRound: first.round,
    revisions: [...new Set(appearances.map((a) => a.revision))],
    rounds: [...new Set(appearances.map((a) => a.round))].sort((a, b) => a - b),
    appearances,
    appearanceCount: appearances.length,
    reraiseCount: appearances.length - 1,
    anchors,
    anchorMoved: anchors.length > 1,
    uniqueEvidence,
    repeatedEvidenceCount,
    hasSupportingEvidence,
    hasProofGap: !hasSupportingEvidence || latest.proofGap,
    proposedActionablePatch: appearances.some(
      (a) => a.presentation === "actionable-patch" || a.proposedPatch,
    ),
    actionablePatchHadProofGap: anyActionablePatchHadProofGap(appearances),
    events,
    sharedEventIds,
    sharedFixIds,
    disposition,
    authorDispositions,
    independentStatus,
    patchVerdict,
    verdict,
    isUnnecessaryChange: detectUnnecessaryChange(
      events,
      disposition,
      independentStatus,
      patchVerdict,
    ),
    attributableExtraRoundEventIds: events
      .filter((e) => e.kind === "extra-round")
      .map((e) => e.id),
    missingEvents: detectFindingMissingEvents(
      events,
      disposition,
      authorDispositions,
      verdict,
      norm,
      changeNotes,
    ),
  };
}

function traceChange(
  change: ChangeRecord,
  verdictsByKey: Map<string, IndependentVerdict>,
  matchedVerdictKeys: Set<string>,
  missingNotes: MissingEventNote[],
): TracedChange {
  const { grouped, findingIdToKey } = groupAppearances(change);
  const { sortedEvents, eventsByKey, eventDistinctKeys, orphanEvents } =
    linkEvents(change, findingIdToKey);

  const changeNotes = missingNotes.filter((n) => n.changeId === change.id);
  const tracedCauses = new Set(
    [...grouped.values()].map((apps) =>
      normalizeCause((apps[0] as FindingAppearance).cause),
    ),
  );
  const changeLevelMissing = [
    ...changeNotes
      .filter(
        (n) =>
          n.cause === undefined || !tracedCauses.has(normalizeCause(n.cause)),
      )
      .map((n) =>
        n.cause === undefined
          ? `missing ${n.expectedKind}: ${n.reason}`
          : `missing ${n.expectedKind} (unmatched cause ${n.cause}): ${n.reason}`,
      ),
    ...orphanEvents.map(
      (o) =>
        `orphan ${o.kind} event ${o.eventId} references unknown finding(s): ${o.unknownFindingIds.join(", ")}`,
    ),
  ];

  const tracedFindings: TracedFinding[] = [];
  for (const [key, appearances] of grouped.entries()) {
    const verdict = verdictsByKey.get(key) ?? null;
    if (verdict !== null) matchedVerdictKeys.add(key);
    tracedFindings.push(
      buildTracedFinding(
        change,
        key,
        appearances,
        eventsByKey.get(key) ?? [],
        eventDistinctKeys,
        verdict,
        changeNotes,
      ),
    );
  }

  return {
    id: change.id,
    sample: change.sample,
    ...(change.controlLabel !== undefined
      ? { controlLabel: change.controlLabel }
      : {}),
    findings: tracedFindings,
    reviewerRuns: [...change.reviewerRuns].sort(compareChronological),
    uniqueEvents: sortedEvents,
    orphanEvents,
    missingEvents: changeLevelMissing,
  };
}

/** Trace every change, finding lifecycle, event linkage, and independent verdict. */
export function traceDataset(dataset: EvidenceDataset): TraceResult {
  const verdictsByKey = new Map<string, IndependentVerdict>();
  for (const verdict of dataset.verdicts) {
    verdictsByKey.set(
      `${verdict.changeId}::${normalizeCause(verdict.cause)}`,
      verdict,
    );
  }
  const matchedVerdictKeys = new Set<string>();
  const changes = dataset.changes.map((change) =>
    traceChange(
      change,
      verdictsByKey,
      matchedVerdictKeys,
      dataset.missingEvents,
    ),
  );
  return {
    findings: changes.flatMap((c) => c.findings),
    changes,
    orphanEvents: changes.flatMap((c) => c.orphanEvents),
    orphanVerdicts: dataset.verdicts.filter(
      (v) =>
        !matchedVerdictKeys.has(`${v.changeId}::${normalizeCause(v.cause)}`),
    ),
    missingEventNotes: dataset.missingEvents,
  };
}
