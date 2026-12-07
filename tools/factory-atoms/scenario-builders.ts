/**
 * Shared builders for the eight canonical deterministic Jig scenarios (S1–S8).
 */
import type {
  AdrCode,
  AtomKind,
  AtomNode,
  BoardColumn,
  CiStatus,
  GlyphId,
  HostLane,
  HubEdge,
  IssueLink,
  OwnerKind,
  PrCiCheck,
  PrDetail,
  PrThread,
  ScenarioStep,
  WaapiTrack,
} from "./model.ts";

export const PULSE_TRACK: WaapiTrack = {
  id: "signal-pulse",
  selector: ".fav-ambient-pulse",
  durationMs: 3600,
  activeFraction: 0.5,
  keyframes: [
    { offset: 0, opacity: 0.4, transform: "scale(1)" },
    { offset: 0.5, opacity: 1, transform: "scale(1.16)" },
    { offset: 1, opacity: 0.4, transform: "scale(1)" },
  ],
};

export const GLIDE_TRACK: WaapiTrack = {
  id: "rail-glide",
  selector: ".fav-ambient-pulse",
  durationMs: 4000,
  activeFraction: 0.45,
  keyframes: [
    { offset: 0, opacity: 0.35, transform: "translateX(0px)" },
    { offset: 0.45, opacity: 1, transform: "translateX(14px)" },
    { offset: 1, opacity: 0.35, transform: "translateX(0px)" },
  ],
};

export const MERGE_GATE: AtomNode = {
  id: "MG-1",
  kind: "merge-gate",
  label: "Human Merge",
  detail: "Only a person merges to main",
  owner: "human",
  column: "ready-to-merge",
  glyph: "sym-human-hex",
  badge: "stop-wall",
  adr: "ADR-0003",
};

export function atom(
  id: string,
  kind: AtomKind,
  label: string,
  detail: string,
  owner: OwnerKind,
  column?: BoardColumn,
  glyph?: GlyphId,
  badge?: string,
  adr?: AdrCode,
  status?: string,
): AtomNode {
  return {
    id,
    kind,
    label,
    detail,
    owner,
    ...(column ? { column } : {}),
    ...(glyph ? { glyph } : {}),
    ...(badge ? { badge } : {}),
    ...(adr ? { adr } : {}),
    ...(status ? { status } : {}),
  };
}

export function checks(
  unit: CiStatus,
  extra?: PrCiCheck,
): readonly PrCiCheck[] {
  const list: PrCiCheck[] = [
    { id: "c1", name: "format & lint", status: "pass" },
    { id: "c2", name: "typecheck", status: "pass" },
    { id: "c3", name: "unit tests", status: unit },
  ];
  if (extra) list.push(extra);
  return list;
}

export function pr(
  id: string,
  title: string,
  issueId: string,
  worktree: string,
  stage: PrDetail["stage"],
  opts: {
    host?: string;
    driveRound?: number;
    ciStatus?: CiStatus;
    hasConflict?: boolean;
    conflictResolved?: boolean;
    labels?: readonly string[];
    checks?: readonly PrCiCheck[];
    threads?: readonly PrThread[];
    parkedReason?: string;
  } = {},
): PrDetail {
  return {
    id,
    title,
    issueId,
    worktree,
    host: opts.host ?? "Host A",
    stage,
    driveRound: opts.driveRound ?? 1,
    maxRounds: 5,
    ciStatus: opts.ciStatus ?? "pass",
    hasConflict: opts.hasConflict ?? false,
    conflictResolved: opts.conflictResolved ?? true,
    labels: opts.labels ?? ["jig:driving"],
    checks: opts.checks ?? checks(opts.ciStatus ?? "pass"),
    threads: opts.threads ?? [],
    humanMergeRequired: true,
    ...(opts.parkedReason ? { parkedReason: opts.parkedReason } : {}),
  };
}

export function host(
  id: string,
  name: string,
  activeWorktrees: readonly string[],
  cols: Partial<Record<BoardColumn, number>>,
  status: string,
): HostLane {
  return {
    id,
    name,
    repo: "repo-alpha",
    activeWorktrees,
    columnCounts: {
      coming: cols.coming ?? 0,
      "picking-up": cols["picking-up"] ?? 0,
      driven: cols.driven ?? 0,
      "needs-you": cols["needs-you"] ?? 0,
      "ready-to-merge": cols["ready-to-merge"] ?? 0,
      merged: cols.merged ?? 0,
    },
    status,
    reportsToHub: true,
  };
}

export function makeStep(
  step: number,
  tMs: number,
  title: string,
  caption: string,
  activeAtomIds: readonly string[],
  atoms: readonly AtomNode[],
  hosts: readonly HostLane[],
  opts: {
    links?: readonly IssueLink[];
    prs?: readonly PrDetail[];
    hubEdges?: readonly HubEdge[];
    followupOpenedPr?: boolean;
  } = {},
): ScenarioStep {
  return {
    step,
    tMs,
    title,
    caption,
    activeAtomIds,
    atoms,
    links: opts.links ?? [],
    prs: opts.prs ?? [],
    hosts,
    hubEdges: opts.hubEdges ?? [],
    ...(opts.followupOpenedPr !== undefined
      ? { followupOpenedPr: opts.followupOpenedPr }
      : {}),
  };
}
