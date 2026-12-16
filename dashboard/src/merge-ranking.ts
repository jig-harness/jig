import type {
  LineReady,
  LineSnapshot,
  MergeRankingEvidence,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { comparePriority, observationMs } from "./relay-model.ts";

type BoundEvidence = MergeRankingEvidence & {
  baseBranch: string;
  baseHead: string;
  observedAt: string;
};

export interface MergeCandidate {
  key: string;
  ready: LineReady;
  evidence: BoundEvidence;
}

export function mergeKey(repo: string, pr: number): string {
  return `${repo.toLowerCase()}#${pr}`;
}

function baseKey(repo: string, branch: string): string {
  return JSON.stringify([repo.toLowerCase(), branch]);
}

/** Evidence scoped to the same head and to an observed base revision. */
function boundMergeEvidence(ready: LineReady): BoundEvidence | null {
  const { mergeEvidence: e } = ready;
  if (
    !e?.baseBranch ||
    !e.baseHead ||
    !e.observedAt ||
    observationMs(e.observedAt) === null ||
    !ready.head ||
    e.head !== ready.head
  )
    return null;
  return {
    ...e,
    baseBranch: e.baseBranch,
    baseHead: e.baseHead,
    observedAt: e.observedAt,
  };
}

export function staleSource(
  line: LineSnapshot | null,
  repo: string,
  host: string | null,
): boolean {
  return (
    (line?.hosts?.some((h) => h.host === host && h.health === "stale") ??
      false) ||
    (line?.repos.some(
      (r) =>
        (r.slug ?? r.lastSlug) === repo &&
        (r.host ?? null) === host &&
        r.unobserved === true,
    ) ??
      false)
  );
}

interface LatestRevision {
  at: number;
  revision: string | null;
}

function recordRevision(
  revisions: Map<string, LatestRevision>,
  key: string,
  at: number,
  revision: string,
) {
  const last = revisions.get(key);
  if (!last || at > last.at) revisions.set(key, { at, revision });
  else if (at === last.at && last.revision !== revision)
    revisions.set(key, { at, revision: null });
}

/** Match readiness as well as the revisions so a newer change of lane or target invalidates an older card. */
function readinessOf(ready: LineReady): string {
  return JSON.stringify([
    ready.head,
    ready.lane,
    ready.command !== null,
    ready.mergeEvidence?.baseBranch ?? null,
    ready.mergeEvidence?.baseHead ?? null,
  ]);
}

function latestReadyRevisions(line: LineSnapshot | null) {
  const readiness = new Map<string, LatestRevision>();
  const bases = new Map<string, LatestRevision>();
  for (const ready of line?.ready ?? []) {
    if (staleSource(line, ready.repo, ready.host ?? null)) continue;
    const at = observationMs(ready.mergeEvidence?.observedAt);
    if (at === null) continue;
    const key = mergeKey(ready.repo, ready.pr);
    recordRevision(readiness, key, at, readinessOf(ready));
    const evidence = boundMergeEvidence(ready);
    if (evidence)
      recordRevision(
        bases,
        baseKey(ready.repo, evidence.baseBranch),
        at,
        evidence.baseHead,
      );
  }
  return { readiness, bases };
}

const ISSUES = new Intl.Collator("en", { numeric: true });

function issueOrder(a: LineReady, b: LineReady): number {
  const left = a.links?.items[0]?.key;
  const right = b.links?.items[0]?.key;
  if (left === undefined) return right === undefined ? 0 : 1;
  if (right === undefined) return -1;
  return ISSUES.compare(left, right);
}

function compareCandidates(a: MergeCandidate, b: MergeCandidate): number {
  const left = a.evidence;
  const right = b.evidence;
  return (
    comparePriority(left.issuePriority, right.issuePriority) ||
    right.dependencyHoldsReleased.length -
      left.dependencyHoldsReleased.length ||
    (right.highRiskChangedLines ?? -1) - (left.highRiskChangedLines ?? -1) ||
    (right.totalChangedLines ?? -1) - (left.totalChangedLines ?? -1) ||
    (observationMs(left.readySince) ?? Infinity) -
      (observationMs(right.readySince) ?? Infinity) ||
    a.ready.repo.localeCompare(b.ready.repo, "en") ||
    issueOrder(a.ready, b.ready) ||
    a.ready.pr - b.ready.pr
  );
}

function candidateOf(
  line: LineSnapshot,
  ready: LineReady,
  { readiness, bases }: ReturnType<typeof latestReadyRevisions>,
): MergeCandidate | null {
  if (ready.lane !== "merge-now" || !ready.command) return null;
  if (staleSource(line, ready.repo, ready.host ?? null)) return null;
  const key = mergeKey(ready.repo, ready.pr);
  const evidence = boundMergeEvidence(ready);
  if (
    !evidence ||
    readiness.get(key)?.revision !== readinessOf(ready) ||
    bases.get(baseKey(ready.repo, evidence.baseBranch))?.revision !==
      evidence.baseHead
  )
    return null;
  return { key, ready, evidence };
}

/** Suggested order with any local moves applied. Other authorized hosts can expose a newer revision. */
export function rankedMerge(
  line: LineSnapshot | null,
  localOrder: readonly string[] = [],
  source = line,
): MergeCandidate[] {
  if (line === null) return [];
  const revisions = latestReadyRevisions(source);
  const candidates = new Map<string, MergeCandidate>();
  for (const ready of line.ready ?? []) {
    const candidate = candidateOf(line, ready, revisions);
    if (!candidate) continue;
    const current = candidates.get(candidate.key);
    if (
      !current ||
      (observationMs(candidate.evidence.observedAt) ?? 0) >
        (observationMs(current.evidence.observedAt) ?? 0)
    )
      candidates.set(candidate.key, candidate);
  }
  const position = new Map(localOrder.map((key, index) => [key, index]));
  return [...candidates.values()].sort(
    (a, b) =>
      (position.get(a.key) ?? Infinity) - (position.get(b.key) ?? Infinity) ||
      compareCandidates(a, b),
  );
}

/** All known pull requests on the selected base need a fresh check after it changes. */
export function mergeImpact(
  line: LineSnapshot | null,
  pick: MergeCandidate,
  source = line,
) {
  const { ready: chosen, evidence } = pick;
  const { readiness } = latestReadyRevisions(source);
  const peers = new Map<number, LineReady>();
  for (const ready of line?.ready ?? []) {
    if (
      ready.pr === chosen.pr ||
      ready.repo.toLowerCase() !== chosen.repo.toLowerCase() ||
      ready.mergeEvidence?.baseBranch !== evidence.baseBranch ||
      ready.mergeEvidence.head !== ready.head ||
      readiness.get(mergeKey(ready.repo, ready.pr))?.revision !==
        readinessOf(ready)
    )
      continue;
    const previous = peers.get(ready.pr);
    const at = observationMs(ready.mergeEvidence.observedAt) ?? -Infinity;
    if (
      !previous ||
      at > (observationMs(previous.mergeEvidence?.observedAt) ?? -Infinity)
    )
      peers.set(ready.pr, ready);
  }
  const recheck = [...peers.values()].sort((a, b) => a.pr - b.pr);
  const sharedFiles = evidence.recheckHints.flatMap((hint) => {
    const ready = peers.get(hint.pr);
    return ready?.head === hint.head
      ? [{ ready, files: hint.sharedFiles }]
      : [];
  });
  return { recheck, sharedFiles };
}
