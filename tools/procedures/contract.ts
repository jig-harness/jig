/**
 * What the parts of a procedure replay hand each other: the frozen limits,
 * the case manifest, the confined check's launch and the closed set of
 * reasons a case is incomplete. The rules behind them are the
 * [pilot protocol](../../docs/procedure-pilot.md)'s and
 * [ADR-0032](../../docs/adr/ADR-0032-procedure-permissions.md)'s.
 */
import type { Outcome } from "../../plugin/shared/outcome.ts";

/** The pilot's ceilings (docs/procedure-pilot.md § Admission and stopping). A grant may lower one and never raise it. */
export const CEILINGS = {
  /** One check, and one judge session. */
  checkMs: 300_000,
  judgeMs: 300_000,
  /** One judge request: what it sends, and all it generates, reasoning included. */
  inputTokens: 16_000,
  outputTokens: 4_000,
  /** One procedure, controls, retries and failures included: US$20 in micro-dollars. */
  procedureMicros: 20_000_000,
  /** The study runs serially. */
  concurrent: 1,
} as const;

/** Why a case has no usable result. Closed: a reader never parses a sentence to tell them apart. */
export const INCOMPLETE_REASONS = [
  "missing-evidence",
  "unknown-selection",
  "partial-evidence",
  "unsafe-evidence",
  "denied",
  "not-confined",
  "check-failed",
  "unsafe-output",
  "unblinded-output",
  "malformed-response",
  "too-large",
  "unaffordable",
  "already-attempted",
  "route-drift",
  "provider-failure",
  "timeout",
  "cancelled",
] as const;

export type IncompleteReason = (typeof INCOMPLETE_REASONS)[number];

/** One historical comparison, as both arms may know it. It carries no selection reason, control label, later fix or grading material. */
export interface CaseInput {
  study: string;
  instance: string;
  case: string;
  /** The canonical repository identity (`owner/name`). */
  repository: string;
  /** Full commit identifiers; `base` is `head`'s first parent. */
  base: string;
  head: string;
  scope: string;
  /** The frozen observation time, an ISO instant; an input, never the clock. */
  observedAt: string;
  /** The evidence readers the procedure requires, by name. */
  required: readonly string[];
}

export type Coverage = "complete" | "partial" | "unavailable";

/** One reader's evidence, as the manifest records it. */
export interface EvidenceRecord {
  /** The identifier a response cites: the reader's name. */
  id: string;
  readerVersion: string;
  repository: string;
  revision: string;
  scope: string;
  observedAt: string;
  /** SHA-256 of the sanitized content; `null` when there is none. */
  digest: string | null;
  bytes: number;
  coverage: Coverage;
  /** Why coverage is not complete; `null` when it is. */
  gap: string | null;
}

export interface CaseManifest {
  version: 1;
  study: string;
  instance: string;
  case: string;
  repository: string;
  base: string;
  head: string;
  scope: string;
  observedAt: string;
  /** The digest of the sanitizing policy the evidence passed. */
  sanitizer: string;
  evidence: EvidenceRecord[];
  status: "complete" | "incomplete";
  /** The required readers whose evidence is missing or partial, in name order. */
  missing: string[];
}

/** A case's manifest with the sanitized content each digest names. */
export interface CaseSnapshot {
  manifest: CaseManifest;
  /** SHA-256 of the manifest's canonical JSON. */
  digest: string;
  /** Canonical JSON text by evidence id; only evidence with a digest has one. */
  contents: ReadonlyMap<string, string>;
}

/** A trusted file handed to a confined check, verified against its recorded digest where it is used. */
export interface StagedFile {
  /** A relative path inside the sandbox directory it is staged in. */
  path: string;
  bytes: Uint8Array;
  /** The digest recorded when the procedure was resolved. */
  sha256: string;
}

/** One check, started in a disposable environment. */
export interface CheckLaunch {
  /** The program first, then every asset it imports; mounted read-only at `/procedure`. */
  program: readonly [StagedFile, ...StagedFile[]];
  /** The case's evidence; mounted read-only at `/case`. */
  inputs: readonly StagedFile[];
  /** The structured request, written to standard input. */
  request: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

/** A check that ran to an exit of zero. Both texts are raw and untrusted, within the runner's bounds. */
export interface CheckOutput {
  stdout: string;
  stderr: string;
  durationMs: number;
}

export type RunnerCode =
  /** The host cannot confine a check, or no longer the way it was verified. */
  | "not-confined"
  /** A staged file does not match its recorded digest. */
  | "digest-mismatch"
  | "timeout"
  | "cancelled"
  | "too-large"
  /** The check exited nonzero, was killed at a resource limit, or could not start. */
  | "check-failed";

/** Runs checks in one verified confinement. `verifyConfinement` (confinement.ts) is the only source of a real one. */
export interface CheckRunner {
  /** A digest of the profile, its limits and the host programs that enforce it. */
  readonly identity: string;
  run(launch: CheckLaunch): Promise<Outcome<CheckOutput, RunnerCode>>;
}
