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
  priority: IssuePriority;
  source: RelayWorkSource;
  links?: LineLinks | undefined;
  workEvidence?: WorkEvidence | undefined;
  mergeEvidence?: MergeRankingEvidence | undefined;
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

function readyItem(r: LineReady, forges: Forges): RelayWorkItem {
  const target = `PR #${r.pr}`;
  const linked = firstLinkedItem(r.repo, r.links, forges);
  return {
    id: `${r.host ?? ""}:${r.repo}:${target}`,
    repo: r.repo,
    host: r.host ?? null,
    hostName: hostLabel(r),
    target,
    issueKey: linked.key,
    issueUrl: linked.url,
    prNumber: r.pr,
    prUrl: resolvePrLink(r.repo, r.pr, r.url, forges),
    title: r.title,
    state: r.lane ?? r.place,
    priority: r.mergeEvidence?.issuePriority ?? "unknown",
    source: "ready",
    links: r.links,
    workEvidence: r.workEvidence,
    mergeEvidence: r.mergeEvidence,
  };
}

function sessionItem(s: LineSession, forges: Forges): RelayWorkItem {
  return {
    id: `${s.host ?? ""}:${s.repo}:${s.target}`,
    repo: s.repo,
    host: s.host ?? null,
    hostName: hostLabel(s),
    target: s.target,
    ...targetIdentity(s, forges),
    title: s.title,
    state: s.stage,
    priority: "unknown",
    source: "session",
    links: s.links,
    workEvidence: s.workEvidence,
  };
}

function needItem(n: LineNeed, forges: Forges): RelayWorkItem {
  return {
    id: `${n.host ?? ""}:${n.repo}:${n.target}`,
    repo: n.repo,
    host: n.host ?? null,
    hostName: hostLabel(n),
    target: n.target,
    ...targetIdentity(n, forges),
    title: n.title,
    state: n.cause,
    priority: "unknown",
    source: "need",
    links: n.links,
  };
}

function queueItem(q: LineQueued, forges: Forges): RelayWorkItem {
  return {
    id: `${q.host ?? ""}:${q.repo}:${q.target}`,
    repo: q.repo,
    host: q.host ?? null,
    hostName: hostLabel(q),
    target: q.target,
    ...targetIdentity(q, forges),
    title: q.title,
    state: q.group,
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
): RelayWorkItem[] {
  if (line === null) return [];
  const all = [
    ...(line.ready ?? []).map((r) => readyItem(r, forges)),
    ...line.sessions.map((s) => sessionItem(s, forges)),
    ...line.needs
      .filter((n) => n.repo !== "host" && n.target.trim() !== "")
      .map((n) => needItem(n, forges)),
    ...line.queue.map((q) => queueItem(q, forges)),
  ];
  const seen = new Set<string>();
  return all.filter((item) => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
}
