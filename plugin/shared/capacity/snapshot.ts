/**
 * The `capacity-snapshot/v1` report: what a dispatch host's accounts,
 * stages and models spent over a window, which `jig dispatch capacity`
 * prints and `/jig:capacity` renders. Its shape is a contract: a field may
 * be added, but a change to an existing one is a new schema.
 *
 * It carries counts, durations, times, stage and account names, model
 * identifiers and numeric utilization only. Every string in it has one of
 * the shapes below, which `validate.ts` checks before anything prints the
 * report; free text from a transcript or a database never reaches it.
 */
import type { M0Tier } from "../model-families.ts";
import type { QuotaReading } from "../agent-harness/port.ts";
import type { TokenAnatomy } from "../agent-harness/token-anatomy.ts";

export const CAPACITY_SCHEMA = "capacity-snapshot/v1";

/** The stage rows every v1 snapshot has, including sessions started outside the dispatcher. */
export const REQUIRED_DISPATCH_STAGES = [
  "pickup",
  "rearm",
  "followup",
  "steward",
  "takeover",
  "interactive",
] as const;
/** Each stage a snapshot measures, with epic acceptance reported when present. */
export const DISPATCH_STAGES = [
  ...REQUIRED_DISPATCH_STAGES,
  "epic-accept",
] as const;
export type DispatchStage = (typeof DISPATCH_STAGES)[number];

/** The stage an external reviewer's work is reported under, and its tiers. */
export const REVIEW_STAGE = "ai-review";
export const REVIEW_TIERS = ["base", "high_risk"] as const;
export type ReviewTier = (typeof REVIEW_TIERS)[number];

/** The stages whose work is mechanical: a frontier model on one is a finding. */
export const MECHANICAL_STAGES: readonly DispatchStage[] = [
  "followup",
  "steward",
];
/** The M0 tiers a finding calls frontier. */
export const FRONTIER_TIERS: readonly M0Tier[] = ["strategic", "judgment"];

/** A frontier model's least share of a mechanical stage's tokens, in percent, that is a finding. */
export const FRONTIER_SHARE_MIN_PCT = 10;
/** The share of ticks, in percent, above which an account held at its safety ceiling is a finding. */
export const SAFETY_CEILING_OUTAGE_PCT = 40;
/** A stage's cache-hit percent below which its cache use is a finding, once its input reaches `LOW_CACHE_MIN_INPUT`. */
export const LOW_CACHE_HIT_PCT = 50;
export const LOW_CACHE_MIN_INPUT = 1_000_000;

/** One model's share of a stage. */
export interface ModelShare {
  model: string;
  /** Its M0 tier, from Jig's model families; `null` for a model outside them. */
  tier: M0Tier | null;
  tokens: TokenAnatomy;
  /** Its share of the stage's tokens, in percent. */
  sharePct: number;
}

/** One stage's token anatomy over the window. */
export interface StageAnatomy {
  stage: DispatchStage | typeof REVIEW_STAGE;
  /** For `ai-review`, the review tier. */
  tier?: ReviewTier;
  /** Launches the dispatcher made of it in the window; reviews for `ai-review`; `null` for `interactive`. */
  launches: number | null;
  /** Sessions (or reviews) whose tokens were read. */
  sessions: number;
  /** Launches without measured transcript usage or a complete pass-usage fallback. */
  launchesWithoutUsage: number;
  tokens: TokenAnatomy;
  /** Cache reads as a share of input, in percent; `null` with no input. */
  cacheHitPct: number | null;
  models: ModelShare[];
}

/** An account's wall as the dispatcher recorded it, while it stands. */
export interface StandingWall {
  resetAt: string;
  /** A provider's refusal class, for a wall that stands for one. */
  refusal: "rate-limited" | "too-costly" | "unauthorized" | null;
}

/** Why an account's sessions were not read, or not all of them: `truncated` when the listing reached its bound. */
export type TelemetryGap =
  | "unknown-harness"
  | "no-telemetry"
  | "not-supplied"
  | "truncated";

/** Why an account's spend in its quota window is unknown. */
export type SpendGap =
  /** Its program recorded no quota reading. */
  | "no-reading"
  /** The reading has no weekly window with a length and a reset. */
  | "no-window"
  /** The window the reading belongs to has closed since. */
  | "stale"
  /** The window opened before the report's window, so part of its spend was not read. */
  | "before-data"
  /** Its program's sessions are not read, so nothing says what it spent. */
  | "no-sessions";

/** The quota window an account's spend is measured in. */
export const SPEND_WINDOW_MINUTES = 7 * 24 * 60;

export interface AccountTelemetry {
  name: string;
  /** The agent harness the account runs. */
  harness: string;
  launches: number;
  /** Hours its launches ran, a day on average over the window. */
  agentHoursPerDay: number;
  tokens: TokenAnatomy;
  /** Ticks whose receipt reported the account's weight. */
  ticks: number;
  /** Shares of those ticks, in percent, it was held at its safety ceiling, walled, or weighted 0 by a person; `null` with no tick. */
  safetyCeilingPct: number | null;
  wallHitPct: number | null;
  manualZeroPct: number | null;
  /** Its startup state: a sign-in or startup-breaker fault and its quick deaths in a row; `null` when no launch recorded one. */
  startup: {
    problem: "sign-in" | "breaker" | null;
    since: string | null;
    quickDeaths: number;
  } | null;
  quota: {
    /** The newest reading its program recorded on this machine; `null` when none. */
    reading: QuotaReading | null;
    wall: StandingWall | null;
    /**
     * The tokens its sessions spent from when the reading's weekly window
     * opened to when the reading was taken: what the reading's used share
     * stands for. `null` when that cannot be known (`spendGap`).
     * `complete` is false when some of that spend could not be counted
     * toward it, so `tokens` is a floor.
     */
    spentInWindow: {
      window: string;
      openedAt: string;
      tokens: number;
      complete: boolean;
    } | null;
    spendGap: SpendGap | null;
  };
  /** Why its sessions were not read; `null` when they were. */
  telemetryGap: TelemetryGap | null;
}

export interface ConcurrencyPercentiles {
  p50: number;
  p75: number;
  p90: number;
  p95: number;
  p99: number;
  max: number;
  /** Samples taken, one each `stepMinutes`. */
  samples: number;
  stepMinutes: number;
}

export interface Coupling {
  pickups: number;
  /** Each a count per pickup in the window; `null` with no pickup. */
  rearmPerPickup: number | null;
  followupPerPickup: number | null;
  takeoverPerPickup: number | null;
  /** Reviews (each counted once, whatever models it used) per pickup; `null` with no pickup or no review database. */
  reviewPerPickup: number | null;
  /** Launches running at once on this host. */
  concurrency: ConcurrencyPercentiles;
  /** Launches in the window with no end recorded, counted as running to its end. */
  openLaunches: number;
}

export type FindingKind =
  | "frontier-on-mechanical-stage"
  | "safety-ceiling-outage"
  | "low-cache-hit";

export interface Finding {
  kind: FindingKind;
  /** The stage or account it is about. */
  subject: string;
  /** The model it is about, for a frontier model's finding. */
  model?: string;
  /** The measured value and the threshold it crossed, in percent. */
  valuePct: number;
  thresholdPct: number;
}

/** One review database joined into the snapshot. */
export interface ReviewSource {
  source: string;
  reviews: number;
  /** Rows that did not have the export's shape and were left out. */
  rowsLeftOut: number;
}

/** The outcomes a `jig worker` brief records. */
export const WORKER_STATUSES = [
  "ok",
  "blocked",
  "failed",
  "timeout",
  "refused",
] as const;
export type WorkerOutcome = (typeof WORKER_STATUSES)[number];

/** How completely a worker read a brief's token counts. */
export const WORKER_USAGE_READS = [
  "complete",
  "partial",
  "unavailable",
] as const;
export type WorkerUsageRead = (typeof WORKER_USAGE_READS)[number];

/**
 * The tokens a group of briefs reported, each the sum over the briefs that
 * reported it, and `null` when none did: an unknown count is never a zero.
 */
export interface WorkerTokenTotals {
  input: number | null;
  cacheWrite: number | null;
  cacheRead: number | null;
  output: number | null;
}

/** What a group of `jig worker` briefs spent and how they ended. */
export interface WorkerSpend {
  briefs: number;
  /** Briefs by how each ended. */
  outcomes: Record<WorkerOutcome, number>;
  /** Briefs by how completely their token counts were read; a token total is a floor while any is `partial` or `unavailable`. */
  usage: Record<WorkerUsageRead, number>;
  tokens: WorkerTokenTotals;
  /** What the priced briefs cost, in millionths of a US dollar; `null` when none was priced. */
  costMicros: number | null;
  /** Briefs whose cost is in `costMicros`. */
  pricedBriefs: number;
  /** The briefs' wall time together, in milliseconds. */
  wallMs: number;
}

/** One role's briefs: `scout`, `review`, `implement`, or a host's own. */
export interface WorkerRoleSpend extends WorkerSpend {
  role: string;
}

/** One account, provider and model's briefs. */
export interface WorkerModelSpend extends WorkerSpend {
  /** The account the briefs ran on; `null` where the record names none. */
  account: string | null;
  provider: string | null;
  model: string;
  /** Its M0 tier, from Jig's model families; `null` for a model outside them. */
  tier: M0Tier | null;
}

/**
 * What `jig worker` briefs on this host spent over the window, from the
 * worker telemetry file. It stands beside the stages and accounts, never in
 * them: a brief's tokens are counted here only, whatever else recorded
 * them. `unreadable` when the file is there and did not read, so its spend
 * is unknown.
 */
export type WorkerSummary =
  | {
      telemetry: "read";
      total: WorkerSpend;
      roles: WorkerRoleSpend[];
      models: WorkerModelSpend[];
      /** Lines in the window that could not be counted as a worker brief and are left out, so the totals are a floor. */
      recordsLeftOut: number;
    }
  | { telemetry: "unreadable" };

export interface CapacitySnapshot {
  schema: typeof CAPACITY_SCHEMA;
  generatedAt: string;
  window: { since: string; until: string; days: number };
  accounts: AccountTelemetry[];
  stages: StageAnatomy[];
  reviewSources: ReviewSource[];
  coupling: Coupling;
  findings: Finding[];
  /** `jig worker` briefs in the window; absent when the host recorded none. */
  workers?: WorkerSummary;
  /** What did not read and is left out of the counts. */
  unread: {
    receipts: number;
    launchRecords: number;
    /** Account startup rows whose history did not read. */
    startupRows: number;
    /** Session files and directories that did not read. */
    sessionFiles: number;
  };
}

/** A name a snapshot carries: an account, a stage, a harness. */
export const NAME_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._@+:-]{0,127}$/;
/** A review export's source name: no `@`, so no address can reach a report as one. */
export const SOURCE_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
/** A model identifier, or `unknown` / `unrecognised` (`token-anatomy.ts`). */
export const MODEL_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,95}(@\d{8})?$/;
/** A moment, ISO 8601 UTC to the millisecond. */
export const ISO_SHAPE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
