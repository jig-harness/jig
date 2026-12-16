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

export interface MergeRecheck {
  ready: LineReady;
  reason: string;
}

type MergeProof = { evidence: BoundEvidence } | { reason: string };

export function mergeKey(repo: string, pr: number): string {
  return `${repo.toLowerCase()}#${pr}`;
}

function baseKey(repo: string, branch: string): string {
  return JSON.stringify([repo.toLowerCase(), branch]);
}

/** Evidence scoped to the same head and to an observed base revision. */
function boundMergeEvidence(ready: LineReady): MergeProof {
  const { mergeEvidence: e } = ready;
  if (!e) return { reason: "Head and base evidence is unavailable." };
  if (!ready.head) return { reason: "The head revision is missing." };
  if (e.head !== ready.head)
    return { reason: "The head has changed since the readiness check." };
  if (e.observedAt === null)
    return { reason: "The observation time is missing." };
  if (observationMs(e.observedAt) === null)
    return { reason: "The observation time is invalid." };
  if (!e.baseBranch || !e.baseHead)
    return { reason: "The base branch or revision is missing." };
  return {
    evidence: {
      ...e,
      baseBranch: e.baseBranch,
      baseHead: e.baseHead,
      observedAt: e.observedAt,
    },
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
  const { observedAt: _observedAt, ...ranking } = ready.mergeEvidence ?? {};
  return JSON.stringify([
    ready.head,
    ready.lane,
    ready.command !== null,
    ranking,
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
    const proof = boundMergeEvidence(ready);
    if ("evidence" in proof)
      recordRevision(
        bases,
        baseKey(ready.repo, proof.evidence.baseBranch),
        at,
        proof.evidence.baseHead,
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

function currentMergeProof(
  ready: LineReady,
  { readiness, bases }: ReturnType<typeof latestReadyRevisions>,
): MergeProof | null {
  const key = mergeKey(ready.repo, ready.pr);
  if (ready.mergeEvidence === undefined)
    return readiness.has(key)
      ? {
          reason:
            "Another report covers this pull request. Its head and base need rechecking.",
        }
      : null;
  const proof = boundMergeEvidence(ready);
  if ("reason" in proof) return proof;
  if (readiness.get(key)?.revision !== readinessOf(ready))
    return {
      reason:
        "Current reports differ on readiness or the target of this pull request.",
    };
  if (
    bases.get(baseKey(ready.repo, proof.evidence.baseBranch))?.revision !==
    proof.evidence.baseHead
  )
    return { reason: "The base has changed since the readiness check." };
  return proof;
}

type MergeNow =
  | { kind: "legacy" }
  | { kind: "ranked"; candidate: MergeCandidate }
  | { kind: "recheck"; reason: string };

function commandIssue(ready: LineReady): string | null {
  if (!ready.command) return "A pinned merge command is unavailable.";
  const head = /(?:^| )--match-head-commit ([0-9a-f]{40})(?: |$)/.exec(
    ready.command,
  )?.[1];
  return head === ready.head
    ? null
    : "The pinned command does not match the current head.";
}

function mergeNowOf(
  line: LineSnapshot,
  ready: LineReady,
  revisions: ReturnType<typeof latestReadyRevisions>,
): MergeNow {
  if (staleSource(line, ready.repo, ready.host ?? null))
    return {
      kind: "recheck",
      reason: "The reporting dispatcher or repository is stale.",
    };
  const proof = currentMergeProof(ready, revisions);
  if (proof && "reason" in proof)
    return { kind: "recheck", reason: proof.reason };
  const command = commandIssue(ready);
  if (command) return { kind: "recheck", reason: command };
  if (proof === null) return { kind: "legacy" };
  return {
    kind: "ranked",
    candidate: {
      ready,
      key: mergeKey(ready.repo, ready.pr),
      evidence: proof.evidence,
    },
  };
}

function orderMerge(
  candidates: Iterable<MergeCandidate>,
  localOrder: readonly string[],
): MergeCandidate[] {
  const position = new Map(localOrder.map((key, index) => [key, index]));
  return [...candidates].sort(
    (a, b) =>
      (position.get(a.key) ?? Infinity) - (position.get(b.key) ?? Infinity) ||
      compareCandidates(a, b),
  );
}

function keepNewer(
  candidates: Map<string, MergeCandidate>,
  candidate: MergeCandidate,
) {
  const current = candidates.get(candidate.key);
  if (
    !current ||
    (observationMs(candidate.evidence.observedAt) ?? 0) >
      (observationMs(current.evidence.observedAt) ?? 0)
  )
    candidates.set(candidate.key, candidate);
}

/** Provides one current Merge board for display, counts, alerts and command shortcuts. */
export function mergeReadiness(
  line: LineSnapshot | null,
  localOrder: readonly string[] = [],
  source = line,
  stale = false,
) {
  if (line === null) return { line: null, order: [], rechecks: [] };
  const revisions = latestReadyRevisions(source);
  const candidates = new Map<string, MergeCandidate>();
  const visible = new Set<LineReady>();
  const rechecks: MergeRecheck[] = [];
  for (const ready of line.ready ?? []) {
    if (stale && ready.lane !== null) {
      rechecks.push({ ready, reason: "The dispatcher report is stale." });
      continue;
    }
    if (ready.lane !== "merge-now") {
      visible.add(ready);
      continue;
    }
    const result = mergeNowOf(line, ready, revisions);
    switch (result.kind) {
      case "legacy":
        visible.add(ready);
        break;
      case "ranked":
        keepNewer(candidates, result.candidate);
        break;
      case "recheck":
        rechecks.push({ ready, reason: result.reason });
        break;
    }
  }
  const order = orderMerge(candidates.values(), localOrder);
  for (const pick of order) visible.add(pick.ready);
  return {
    line: {
      ...line,
      ready: (line.ready ?? []).filter((row) => visible.has(row)),
    },
    order,
    rechecks,
  };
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
      ready.repo.toLowerCase() !== chosen.repo.toLowerCase()
    )
      continue;
    if (ready.mergeEvidence === undefined) {
      peers.set(ready.pr, ready);
      continue;
    }
    if (
      ready.mergeEvidence.baseBranch !== evidence.baseBranch ||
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
