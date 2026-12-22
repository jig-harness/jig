// Deterministic fixture of the Team profile and the change generator. The
// oracle and the actors both derive facts from here, never from the store.
import { createHash } from "node:crypto";

export const profile = {
  hosts: 50,
  repositories: 30,
  issues: 300,
  pulls: 200,
  viewers: 10,
  scopeSize: 27,
} as const;

export const baseMs = 1_700_000_000_000;
/** Seeds start at an earlier revision so a stale row can be older. */
const seedRevision = 10;
const trackerInstance = "trk";
export const forgeInstance = "fg";
export const trackerPartition = `tracker:${trackerInstance}`;
export const pageSize = 50;
const labelNames = Array.from(
  { length: 12 },
  (_, i) => `area-${String.fromCharCode(97 + i)}-label`,
);
const mergeCycle = [
  "clean",
  "behind",
  "blocked",
  "dirty",
  "unknown",
  "clean",
] as const;
export type Mergeable = (typeof mergeCycle)[number];

const pad = (n: number, width: number) => String(n).padStart(width, "0");
export const repoSlug = (r: number) => `o/r${pad(r, 2)}`;
export const issueId = (n: number) => `iss-${pad(n, 4)}`;
export const pullId = (n: number) => `pul-${pad(n, 4)}`;
export const hostId = (n: number) => `h${pad(n, 2)}`;
export const viewerId = (n: number) => `u${n}`;
const sha256 = (text: string) =>
  `sha256:${createHash("sha256").update(text).digest("hex")}`;
export const issueRepo = (n: number) => n % profile.repositories;
export const pullRepo = (n: number) => (n * 7 + 3) % profile.repositories;
export const pullPartition = (n: number) =>
  `repo:["${forgeInstance}","${repoSlug(pullRepo(n))}"]`;
export const repoPartitions = () =>
  Array.from(
    { length: profile.repositories },
    (_, r) => `repo:["${forgeInstance}","${repoSlug(r)}"]`,
  );

/** Pulls linked from an issue: its own number, and one more for every third. */
export function linkedPulls(issue: number): number[] {
  if (issue >= profile.pulls) return [];
  return issue % 3 === 0 ? [issue, (issue + 100) % profile.pulls] : [issue];
}
/** Issues whose rows embed a given pull. */
export function dependentIssues(pull: number): number[] {
  const own = pull < profile.pulls ? [pull] : [];
  const other = (pull + 100) % profile.pulls;
  return other % 3 === 0 && other !== pull ? [...own, other] : own;
}

/** Repositories a viewer may see: all but three, a different three each. */
export function viewerScope(viewer: number): number[] {
  const hidden = new Set(
    [0, 1, 2].map((d) => (viewer * 3 + d) % profile.repositories),
  );
  return Array.from({ length: profile.repositories }, (_, r) => r).filter(
    (r) => !hidden.has(r),
  );
}
const narrowedRepos = [15, 16, 17];
export const narrowScope = (scope: number[]) =>
  scope.filter((r) => !narrowedRepos.includes(r));
export const scopeDigest = (
  subject: string,
  revision: number,
  repos: number[],
) => sha256(`${subject}:${revision}:${repos.join(",")}`);

export interface ItemState {
  readonly id: string;
  readonly kind: "issue" | "pull";
  readonly n: number;
  readonly repo: number;
  rev: number;
  priority: number;
  labelShift: number;
  mergeable: number;
  unresolved: number;
  draft: boolean;
}

function initialItem(kind: "issue" | "pull", n: number): ItemState {
  return {
    id: kind === "issue" ? issueId(n) : pullId(n),
    kind,
    n,
    repo: kind === "issue" ? issueRepo(n) : pullRepo(n),
    rev: seedRevision,
    priority: (n * 3 + Math.floor(n / 7)) % 5,
    labelShift: 0,
    mergeable: n % 6,
    unresolved: n % 3 === 0 ? 2 : 0,
    draft: n % 11 === 0,
  };
}
export const allItems = (): ItemState[] => [
  ...Array.from({ length: profile.issues }, (_, n) => initialItem("issue", n)),
  ...Array.from({ length: profile.pulls }, (_, n) => initialItem("pull", n)),
];

/** The next observed state of an item for change number `k`. */
export function changed(item: ItemState, k: number): ItemState {
  const next = { ...item, rev: item.rev + 1 };
  if (item.kind === "issue") {
    next.priority = (item.priority + 1 + (k % 3)) % 5;
    next.labelShift = item.labelShift + 1;
    return next;
  }
  const variant = k % 4;
  if (variant === 0) next.draft = !item.draft;
  else if (variant === 2) next.unresolved = (item.unresolved + 1) % 4;
  else next.mergeable = (item.mergeable + 1) % mergeCycle.length;
  return next;
}

export const mergeableOf = (item: Pick<ItemState, "mergeable">): Mergeable =>
  mergeCycle[item.mergeable] ?? "unknown";
/** 0 is best. Mirrors the CASE in the shared SQL, written here independently. */
export function readiness(mergeable: string, unresolved: number): number {
  if (mergeable === "clean") return unresolved === 0 ? 0 : 1;
  return mergeable === "behind" || mergeable === "blocked" ? 2 : 3;
}
export const labelsOf = (item: Pick<ItemState, "n" | "labelShift">): string[] =>
  Array.from(
    { length: 8 },
    (_, j) =>
      labelNames[(item.n + item.labelShift + j) % labelNames.length] ?? "",
  ).sort((a, b) => a.localeCompare(b, "en"));

const filler =
  "migrate the scheduling worker so long running reviews keep their lease while ".repeat(
    4,
  );
export const titleOf = (kind: string, id: string) =>
  `${kind} ${id}: ${filler}`.slice(0, 220);
export const authorOf = (n: number) => `user${n % 17}`;
/** A fixture revision: 40 hex characters like a forge commit id, from SHA-256. */
export const sha40 = (seed: string) =>
  createHash("sha256").update(seed).digest("hex").slice(0, 40);

/** The trusted observation the source writer records for an item state. */
export function observationOf(item: ItemState) {
  const observedAtMs = baseMs + item.rev;
  const common = { trust: "trusted", coverage: "complete" } as const;
  if (item.kind === "issue")
    return {
      ...common,
      kind: "tracker",
      observation: {
        sourceInstanceId: trackerInstance,
        namespace: repoSlug(item.repo),
        itemId: item.id,
        issueKey: item.id,
        title: titleOf("Issue", item.id),
        sourceRevision: item.rev,
        observedAtMs,
        state: "open",
        workflowState: "queued",
        priority: item.priority,
        issueLabels: labelsOf(item),
      },
    } as const;
  return {
    ...common,
    kind: "forge",
    repositoryId: repoSlug(item.repo),
    observation: {
      sourceInstanceId: forgeInstance,
      repo: repoSlug(item.repo),
      prNumber: item.n + 1,
      sourceRevision: item.rev,
      observedAtMs,
      headSha: sha40(`head-${item.id}`),
      baseSha: sha40(`base-${item.id}`),
      mergeableState: mergeableOf(item),
      state: "open",
      unresolvedThreadCount: item.unresolved,
      title: titleOf("Pull", item.id),
      author: authorOf(item.n),
      isDraft: item.draft,
      commentCount: item.n % 9,
      additions: 10 + (item.n % 90),
      deletions: item.n % 40,
      changedFiles: 1 + (item.n % 12),
    },
  } as const;
}

/** Nearest-rank percentiles of a latency sample, in milliseconds. */
export function stats(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  const at = (p: number) =>
    Number(
      (sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)] ?? 0).toFixed(2),
    );
  return {
    n: sorted.length,
    p50: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
    max: at(1),
  };
}
export type Stats = ReturnType<typeof stats>;

export const clock = () => performance.now();
export async function until(deadline: number) {
  const wait = deadline - Date.now();
  if (wait > 0) await Bun.sleep(wait);
}
