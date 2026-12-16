/** Shared types, exit codes, and state-directory helpers for `jig worker`. */
import { homedir } from "node:os";
import { join } from "node:path";
import type { UsageRead } from "../dispatch/lib/pass-usage.ts";

const WORKER_MODES = ["ro", "patch", "inplace"] as const;
export type WorkerMode = (typeof WORKER_MODES)[number];

export type WorkerStatus = "ok" | "blocked" | "failed" | "timeout" | "refused";

export type RefusalCode =
  | "role-not-configured"
  | "provider-not-allowed"
  | "policy-unreadable"
  | "provider-held"
  | "spend-cap-exceeded"
  | "wall-active"
  | "capacity-exhausted";

export const WORKER_EXITS = {
  OK: 0,
  FAILED: 1,
  USAGE: 2,
  REFUSED: 3,
  BLOCKED: 4,
} as const;

export type WorkerExitCode = (typeof WORKER_EXITS)[keyof typeof WORKER_EXITS];

/** Built-in default execution mode by role name; custom roles require explicit `--mode`. */
const DEFAULT_MODE_BY_ROLE: Readonly<Record<string, WorkerMode>> = {
  scout: "ro",
  review: "ro",
  implement: "patch",
};

/** Default mode for `role`, or `null` for custom roles that require `--mode`. */
export function defaultModeForRole(role: string): WorkerMode | null {
  return Object.hasOwn(DEFAULT_MODE_BY_ROLE, role)
    ? (DEFAULT_MODE_BY_ROLE[role] ?? null)
    : null;
}

/** Root directory for transient `jig worker` state outside any repository checkout. */
export function workerStateRoot(): string {
  return join(homedir(), ".local", "state", "jig", "workers");
}

/** Parent prompt-cache window (5 minutes): a run slower than this likely misses the parent's cache. */
export const PARENT_CACHE_TTL_MS = 300_000;

export interface WorkerTokens {
  input: number | null;
  cache_write: number | null;
  cache_read: number | null;
  output: number | null;
}

export interface WorkerBriefResult {
  id: string;
  brief_path: string;
  inbox_path: string;
  outbox_md: string;
  outbox_json: string;
  status: WorkerStatus;
  role: string;
  mode: WorkerMode;
  account: string | null;
  provider: string | null;
  harness: string | null;
  model: string | null;
  exit_code: number | null;
  latency_ms: number | null;
  wall_ms: number;
  tree_clean: boolean | null;
  touched_files: string[];
  patch_path: string | null;
  usage: UsageRead;
  tokens: WorkerTokens;
  cost_micros: number | null;
  num_turns: number | null;
  max_turns: number | null;
  hit_turn_cap: boolean;
  cited_paths: string[];
  parent_session: string | null;
  error: string | null;
  question: string | null;
  /** Whether a `--context-file` section was part of this brief's prompt. */
  context_attached: boolean;
  /** What `--session-key` did for this brief; null without the flag. */
  session: WorkerSessionResult | null;
}

/** The outcome of a `--session-key` request for one brief. */
export interface WorkerSessionResult {
  key: string;
  /** The brief continued a prior harness session. */
  reused: boolean;
  /** A session record was written or refreshed for the next run. */
  recorded: boolean;
  /** Why a session was not reused or recorded; null when nothing needs saying. */
  note: string | null;
}

export interface WorkerManifest {
  version: 1;
  run_id: string;
  role: string;
  mode: WorkerMode;
  dir: string;
  repo: string;
  state_dir: string;
  keep: boolean;
  started_at: string;
  finished_at: string;
  wall_ms: number;
  exit_code: WorkerExitCode;
  tree_clean: boolean | null;
  refusal: { code: RefusalCode; reason: string } | null;
  briefs: WorkerBriefResult[];
}

export interface WorkerTelemetryRecord {
  ts: string;
  run_id: string;
  brief_id: string;
  role: string;
  mode: WorkerMode;
  account: string | null;
  provider: string | null;
  harness: string | null;
  model: string | null;
  repo: string;
  status: WorkerStatus;
  latency_ms: number | null;
  wall_ms: number;
  run_wall_ms: number;
  parent_cache_ttl_exceeded: boolean;
  parent_session: string | null;
  rework_tag: string | null;
  parallel: number;
  exit_code: number | null;
  num_turns: number | null;
  max_turns: number | null;
  hit_turn_cap: boolean;
  tree_clean: boolean | null;
  cited_paths: string[];
  usage: UsageRead;
  input_tokens: number | null;
  cache_write_tokens: number | null;
  cache_read_tokens: number | null;
  output_tokens: number | null;
  cost_micros: number | null;
  context_attached: boolean;
  session_key_used: boolean;
  session_reused: boolean;
}

export interface WorkerCheckCandidate {
  account: string;
  provider: string;
  harness: string;
  admitted: boolean;
  free_slots: number;
  reason_code: RefusalCode | null;
  reason: string | null;
}

export interface WorkerCheckResult {
  available: boolean;
  role: string;
  default_mode: WorkerMode | null;
  account: string | null;
  provider: string | null;
  harness: string | null;
  model: string | null;
  effort: string | null;
  timeout_ms: number | null;
  max_concurrency: number | null;
  max_turns: number | null;
  available_slots: number;
  repo: string | null;
  reason_code: RefusalCode | null;
  reason: string | null;
  candidates: WorkerCheckCandidate[];
}
