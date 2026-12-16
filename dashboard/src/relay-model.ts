/**
 * Shared Relay work model built from the scoped `LineSnapshot` contract and
 * wired to the real forge/tracker link resolvers (`links.ts`).
 *
 * Every URL on a work item comes from explicit record URLs or `links.ts`
 * derivation guarded by `safeHref` — never fabricated placeholder links.
 */
import type {
  IssuePriority,
  LineLinks,
  LineNeed,
  LineQueued,
  LineReady,
  LineSession,
  LineSnapshot,
  MergeRankingEvidence,
  WorkEvidence,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { hostLabel } from "./host-stamp.tsx";
import {
  type Forges,
  forgesOf,
  resolveItemLink,
  resolvePrLink,
} from "./links.ts";
import { prNumber } from "./pr-state.ts";

export type RelayWorkSource = "ready" | "need" | "session" | "queue";

export interface RelayWorkItem {
  id: string;
  repo: string;
  host: string | null;
  hostName: string | null;
  target: string;
  issueKey: string | null;
  issueUrl: string | null;
  prNumber: number | null;
  prUrl: string | null;
  title: string | null;
  state: string;
  stage: string;
  reason: string;
  since?: string | undefined;
  waitingSince?: string | undefined;
  stalledSince?: string | undefined;
  head?: string | undefined;
  session?: LineSession | undefined;
  decision?: boolean | undefined;
  priority: IssuePriority;
  source: RelayWorkSource;
  links?: LineLinks | undefined;
  workEvidence?: WorkEvidence | undefined;
}

const PRIORITIES: readonly IssuePriority[] = [
  "urgent",
  "high",
  "medium",
  "low",
  "unset",
  "unknown",
];

export function comparePriority(a: IssuePriority, b: IssuePriority): number {
  return PRIORITIES.indexOf(a) - PRIORITIES.indexOf(b);
}

function itemId(
  host: string | undefined,
  repo: string,
  target: string,
): string {
  const pr = prNumber(target);
  return JSON.stringify([
    host ?? null,
    repo.toLowerCase(),
    pr === null ? target : `PR #${pr}`,
  ]);
}

function firstLinkedItem(
  repo: string,
  links: LineLinks | undefined,
  forges: Forges,
): { key: string | null; url: string | null } {
  const first = links?.items[0];
  if (first === undefined) return { key: null, url: null };
  return {
    key: first.key,
    url: resolveItemLink(repo, first.key, first.url, forges),
  };
}

function resolvePrSide(
  repo: string,
  targetPr: string | null,
  pr: number | null,
  url: string | null,
  links: LineLinks | undefined,
  forges: Forges,
): { prNumber: number | null; prUrl: string | null } {
  const parsed = pr ?? (targetPr === null ? null : Number(targetPr));
  if (parsed !== null) {
    const explicit =
      targetPr !== null
        ? url
        : (links?.prs.find((p) => p.number === parsed)?.url ?? null);
    return {
      prNumber: parsed,
      prUrl: resolvePrLink(repo, parsed, explicit, forges),
    };
  }
  const linked = links?.prs[0];
  if (linked === undefined) return { prNumber: null, prUrl: null };
  return {
    prNumber: linked.number,
    prUrl: resolvePrLink(repo, linked.number, linked.url, forges),
  };
}

function resolveItemSide(
  repo: string,
  target: string,
  isPrTarget: boolean,
  item: string | null,
  url: string | null,
  links: LineLinks | undefined,
  forges: Forges,
): { issueKey: string | null; issueUrl: string | null } {
  const directKey = item ?? (isPrTarget ? null : target);
  if (directKey !== null) {
    const explicit = !isPrTarget
      ? url
      : (links?.items.find((i) => i.key === directKey)?.url ?? null);
    return {
      issueKey: directKey,
      issueUrl: resolveItemLink(repo, directKey, explicit, forges),
    };
  }
  const linked = firstLinkedItem(repo, links, forges);
  return { issueKey: linked.key, issueUrl: linked.url };
}

function targetIdentity(
  record: {
    repo: string;
    target: string;
    pr: number | null;
    item: string | null;
    url: string | null;
    links?: LineLinks | undefined;
  },
  forges: Forges,
) {
  const targetPr = prNumber(record.target);
  return {
    ...resolvePrSide(
      record.repo,
      targetPr,
      record.pr,
      record.url,
      record.links,
      forges,
    ),
    ...resolveItemSide(
      record.repo,
      record.target,
      targetPr !== null,
      record.item,
      record.url,
      record.links,
      forges,
    ),
  };
}

function readyState(row: LineReady, recheck: string | undefined): string {
  if (recheck !== undefined) return "Recheck needed";
  return row.lane === "merge-now"
    ? "Ready"
    : (row.lane ?? row.place).replaceAll("-", " ");
}

function readyItem(
  r: LineReady,
  forges: Forges,
  recheck: string | undefined,
): RelayWorkItem {
  const target = `PR #${r.pr}`;
  const linked = firstLinkedItem(r.repo, r.links, forges);
  return {
    id: itemId(r.host, r.repo, target),
    repo: r.repo,
    host: r.host ?? null,
    hostName: hostLabel(r),
    target,
    issueKey: linked.key,
    issueUrl: linked.url,
    prNumber: r.pr,
    prUrl: resolvePrLink(r.repo, r.pr, r.url, forges),
    title: r.title,
    state: readyState(r, recheck),
    stage: "rearm",
    reason: recheck ?? r.says,
    since: r.since,
    head: r.head,
    priority: currentPriority(r.head, r.mergeEvidence),
    source: "ready",
    links: r.links,
    workEvidence: r.workEvidence,
  };
}

function currentPriority(
  head: string,
  evidence: MergeRankingEvidence | undefined,
): IssuePriority {
  return evidence?.head === head ? evidence.issuePriority : "unknown";
}

function sessionItem(s: LineSession, forges: Forges): RelayWorkItem {
  return {
    id: itemId(s.host, s.repo, s.target),
    repo: s.repo,
    host: s.host ?? null,
    hostName: hostLabel(s),
    target: s.target,
    ...targetIdentity(s, forges),
    title: s.title,
    state:
      s.launch === "pending"
        ? "Launching"
        : s.launch === "unknown"
          ? "Launch unknown"
          : s.waiting
            ? "Waiting"
            : s.drifting
              ? "Drifting"
              : s.stage,
    stage: s.stage,
    reason:
      s.stuck ??
      s.launchReason ??
      s.waiting ??
      s.drifting ??
      s.agent?.state ??
      s.stage,
    since: s.createdAt,
    waitingSince: s.waiting ? (s.agent?.since ?? undefined) : undefined,
    session: s,
    priority: "unknown",
    source: "session",
    links: s.links,
    workEvidence: s.workEvidence,
  };
}

function needItem(n: LineNeed, id: string, forges: Forges): RelayWorkItem {
  return {
    id,
    repo: n.repo,
    host: n.host ?? null,
    hostName: hostLabel(n),
    target: n.target,
    ...targetIdentity(n, forges),
    title: n.title,
    state: n.cause.replaceAll("-", " "),
    stage: n.stage,
    reason: n.reason,
    waitingSince: n.since,
    stalledSince: n.cause === "stalled" ? n.since : undefined,
    decision: n.decisions.length > 0,
    priority: "unknown",
    source: "need",
    links: n.links,
  };
}

function queueItem(q: LineQueued, forges: Forges): RelayWorkItem {
  return {
    id: itemId(q.host, q.repo, q.target),
    repo: q.repo,
    host: q.host ?? null,
    hostName: hostLabel(q),
    target: q.target,
    ...targetIdentity(q, forges),
    title: q.title,
    state: q.group.replaceAll("-", " "),
    stage:
      q.stage ??
      (q.source === "merged"
        ? "followup"
        : prNumber(q.target)
          ? "rearm"
          : "pickup"),
    reason: q.overlap?.text ?? q.why,
    waitingSince: q.hold?.since ?? q.pickupHold?.at,
    priority: "unknown",
    source: "queue",
    links: q.links,
  };
}

/**
 * Projects a `LineSnapshot` into Relay work items with real forge and tracker
 * URLs resolved through `links.ts`. Returns an empty list before a snapshot arrives.
 */
export function relayWorkItems(
  line: LineSnapshot | null,
  forges: Forges = forgesOf(line),
  rechecks: ReadonlyMap<LineReady, string> = new Map(),
): RelayWorkItem[] {
  if (line === null) return [];
  const ready = line.ready ?? [];
  const all = [
    ...ready
      .filter((r) => r.lane !== null)
      .map((r) => readyItem(r, forges, rechecks.get(r))),
    ...line.sessions.map((s) => sessionItem(s, forges)),
    ...line.queue.map((q) => queueItem(q, forges)),
    ...ready
      .filter((r) => r.lane === null)
      .map((r) => readyItem(r, forges, rechecks.get(r))),
  ];
  const unique = new Map<string, RelayWorkItem>();
  for (const item of all) {
    const shown = unique.get(item.id);
    if (!shown) unique.set(item.id, item);
    else unique.set(item.id, withRelatedEvidence(shown, item));
  }
  const { needs, targets } = projectNeeds(line.needs, unique, forges);
  return [
    ...[...unique.values()].filter((item) => !targets.has(item.id)),
    ...needs,
  ];
}

/** Separate needs keep their reason and share any observed work evidence at their target. */
function projectNeeds(
  records: readonly LineNeed[],
  work: ReadonlyMap<string, RelayWorkItem>,
  forges: Forges,
) {
  const needs: RelayWorkItem[] = [];
  const targets = new Set<string>();
  const occurrences = new Map<string, number>();
  for (const need of records) {
    if (need.repo === "host" || need.target.trim() === "") continue;
    const target = itemId(need.host, need.repo, need.target);
    const decision = need.decisions[0];
    const key = JSON.stringify([
      target,
      need.stage,
      need.cause,
      need.stuckRecord,
      decision?.inbox?.questionId ?? decision?.key,
    ]);
    const occurrence = occurrences.get(key) ?? 0;
    occurrences.set(key, occurrence + 1);
    const id = occurrence === 0 ? key : JSON.stringify([key, occurrence]);
    const item = needItem(need, id, forges);
    const related = work.get(target);
    needs.push(related ? withRelatedEvidence(item, related) : item);
    targets.add(target);
  }
  return { needs, targets };
}

function withRelatedEvidence(
  shown: RelayWorkItem,
  other: RelayWorkItem,
): RelayWorkItem {
  return {
    ...shown,
    ...revisionEvidence(shown, other),
    issueKey: shown.issueKey ?? other.issueKey,
    issueUrl: relatedLink(
      shown.issueKey,
      shown.issueUrl,
      other.issueKey,
      other.issueUrl,
    ),
    prNumber: shown.prNumber ?? other.prNumber,
    prUrl: relatedLink(
      shown.prNumber,
      shown.prUrl,
      other.prNumber,
      other.prUrl,
    ),
    title: shown.title ?? other.title,
    since: shown.since ?? other.since,
  };
}

function relatedLink(
  identity: string | number | null,
  url: string | null,
  otherIdentity: string | number | null,
  otherUrl: string | null,
): string | null {
  return (
    url ?? (identity === null || identity === otherIdentity ? otherUrl : null)
  );
}

function revisionEvidence(shown: RelayWorkItem, other: RelayWorkItem) {
  const head = shown.head ?? shown.workEvidence?.head;
  const otherHead = other.head ?? other.workEvidence?.head;
  if (head != null && otherHead != null && head !== otherHead) return {};
  return {
    head: shown.head ?? other.head,
    priority: shown.priority === "unknown" ? other.priority : shown.priority,
    workEvidence: shown.workEvidence ?? other.workEvidence,
    session: shown.session ?? other.session,
  };
}

const ISO_OBSERVATION =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/** Epoch milliseconds of a dated observation from the snapshot. */
export function observationMs(at: string | null | undefined): number | null {
  if (at == null || !ISO_OBSERVATION.test(at)) return null;
  const ms = Date.parse(at);
  if (!Number.isFinite(ms)) return null;

  // Browsers can roll an impossible date into the next month.
  const wall = at.slice(0, 19);
  const wallMs = at.endsWith("Z") ? ms : Date.parse(`${wall}Z`);
  return Number.isFinite(wallMs) &&
    new Date(wallMs).toISOString().startsWith(wall)
    ? ms
    : null;
}
