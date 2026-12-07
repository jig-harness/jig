/**
 * Domain model for the Factory Atoms Visualizer.
 * Closed unions only (no TypeScript `enum`).
 */

export type AtomKind =
  | "epic"
  | "issue"
  | "session"
  | "pr"
  | "thread"
  | "ci-check"
  | "merge-gate"
  | "followup"
  | "dispatcher"
  | "hub";

export type OwnerKind = "script" | "model" | "human" | "followup";
export type SemanticScale = "micro" | "meso" | "macro";
export type ThemeId = "luminous-studio" | "jig-paper";
export type RenderMode = "interactive" | "deck-step";
export type ScenarioId = "S1" | "S2" | "S3" | "S4" | "S5" | "S6" | "S7" | "S8";
export type BoardColumn =
  | "coming"
  | "picking-up"
  | "driven"
  | "needs-you"
  | "ready-to-merge"
  | "merged";
export type ThreadOutcome =
  | "open"
  | "accepted"
  | "rejected"
  | "wont-fix"
  | "deferred"
  | "moot";
export type CiStatus = "queued" | "fail" | "fixing" | "pass";
export type PrStage =
  | "draft"
  | "driving"
  | "needs-human"
  | "converged"
  | "ready"
  | "merged"
  | "followed-up";
export type IssueRelationKind = "parent" | "blocks" | "related";
export type HubEdgeDirection = "webhook-to-hub" | "host-to-hub" | "hub-to-host";
export type AdrCode =
  | "ADR-0003"
  | "ADR-0010"
  | "ADR-0013"
  | "ADR-0016"
  | "ADR-0024"
  | "ADR-0025"
  | "ADR-0029";
export type GlyphId =
  | "sym-human-hex"
  | "sym-server-rack"
  | "sym-repo-item"
  | "sym-owner-script"
  | "sym-owner-model"
  | "sym-epic"
  | "sym-issue"
  | "sym-pr"
  | "sym-thread"
  | "sym-ci-check"
  | "sym-followup"
  | "sym-hub";

export const BOARD_COLUMNS: readonly {
  readonly id: BoardColumn;
  readonly label: string;
}[] = [
  { id: "coming", label: "Coming" },
  { id: "picking-up", label: "Picking up" },
  { id: "driven", label: "Driven" },
  { id: "needs-you", label: "Needs you" },
  { id: "ready-to-merge", label: "Ready to merge" },
  { id: "merged", label: "Merged" },
] as const;

export const SEMANTIC_SCALES: readonly SemanticScale[] = [
  "micro",
  "meso",
  "macro",
] as const;

export const THEMES: readonly ThemeId[] = [
  "luminous-studio",
  "jig-paper",
] as const;

export interface WaapiKeyframe {
  readonly offset: number;
  readonly opacity?: number;
  readonly transform?: string;
  readonly filter?: string;
}

export interface WaapiTrack {
  readonly id: string;
  readonly selector: string;
  readonly durationMs: number;
  readonly activeFraction: number;
  readonly keyframes: readonly WaapiKeyframe[];
}

export interface AtomNode {
  readonly id: string;
  readonly kind: AtomKind;
  readonly label: string;
  readonly detail: string;
  readonly owner: OwnerKind;
  readonly column?: BoardColumn;
  readonly glyph?: GlyphId;
  readonly badge?: string;
  readonly status?: string;
  readonly adr?: AdrCode;
}

export interface IssueLink {
  readonly from: string;
  readonly to: string;
  readonly relation: IssueRelationKind;
  readonly createdBy?: AtomKind;
}

export interface PrThread {
  readonly id: string;
  readonly summary: string;
  readonly outcome: ThreadOutcome;
  readonly filedIssueId?: string;
}

export interface PrCiCheck {
  readonly id: string;
  readonly name: string;
  readonly status: CiStatus;
}

export interface PrDetail {
  readonly id: string;
  readonly title: string;
  readonly issueId: string;
  readonly worktree: string;
  readonly host: string;
  readonly stage: PrStage;
  readonly driveRound: number;
  readonly maxRounds: number;
  readonly ciStatus: CiStatus;
  readonly hasConflict: boolean;
  readonly conflictResolved: boolean;
  readonly labels: readonly string[];
  readonly checks: readonly PrCiCheck[];
  readonly threads: readonly PrThread[];
  readonly parkedReason?: string;
  readonly humanMergeRequired: boolean;
}

export interface HostLane {
  readonly id: string;
  readonly name: string;
  readonly repo: string;
  readonly activeWorktrees: readonly string[];
  readonly columnCounts: Readonly<Record<BoardColumn, number>>;
  readonly status: string;
  readonly reportsToHub: boolean;
}

export interface HubEdge {
  readonly from: string;
  readonly to: string;
  readonly direction: HubEdgeDirection;
  readonly label: string;
  readonly authoritativeCommand: boolean;
  readonly plannedOnly?: boolean;
}

export interface ScenarioStep {
  readonly step: number;
  readonly tMs: number;
  readonly title: string;
  readonly caption: string;
  readonly activeAtomIds: readonly string[];
  readonly atoms: readonly AtomNode[];
  readonly links: readonly IssueLink[];
  readonly prs: readonly PrDetail[];
  readonly hosts: readonly HostLane[];
  readonly hubEdges: readonly HubEdge[];
  readonly followupOpenedPr?: boolean;
  readonly mergeByNonHuman?: boolean;
}

export interface ScenarioSpec {
  readonly id: ScenarioId;
  readonly title: string;
  readonly summary: string;
  readonly primaryScale: SemanticScale;
  readonly adrs: readonly AdrCode[];
  readonly steps: readonly ScenarioStep[];
  readonly restStepIndex: number;
  readonly waapiTracks: readonly WaapiTrack[];
}

export interface InvariantViolation {
  readonly adr: AdrCode;
  readonly rule: string;
  readonly scenarioId: ScenarioId;
  readonly step: number;
  readonly message: string;
}

export { validateScenario, validateScenarios } from "./validate.ts";
