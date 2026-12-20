/**
 * What the contract (`dashboard-contract.ts`) says of a machine rather than of
 * a piece of work: a host's load, the local loop's view of its runs, and the
 * hub's own health. Types only, re-exported by the contract, which is where a
 * reader imports them from.
 */

/** The host's gauges the load factor reads (`load.ts`). */
export type LoadGauge =
  | "memory"
  | "processors"
  | "test-lock"
  | "validation"
  | "disk"
  | "forge"
  | "accounts";

/** The kinds of launch, each with its own memory reservation. */
export type LoadKind =
  | "pickup"
  | "drive"
  | "followup"
  | "steward"
  | "epic-accept";

/** One gauge as the tick read it, under the act lock. */
export interface LineLoadGauge {
  gauge: LoadGauge;
  /** Its fill against its line: `1` at the line; `null` when the host cannot read it. */
  fill: number | null;
  /** What it read, for a person ("12.3 GiB available of 62.5 GiB"); why not, when it read nothing. */
  reads: string;
  /** Its line, for a person ("15% of memory kept free"). */
  line: string;
}

/** A launch a gauge refused: held when enforcement is on, else started and reported as one it would hold. */
export interface LineLoadHold {
  repo: string;
  target: string;
  kind: LoadKind;
  gauge: LoadGauge;
  detail: string;
  /** Whether it was held (`load.enforce: true`) rather than started. */
  held: boolean;
}

/** What the load factor read and decided in a tick. */
export interface LineLoad {
  /** Whether it holds the launches a gauge refuses (`load.enforce`). */
  enforce: boolean;
  /** Where the load enforcement setting came from, when the local file supplied it. */
  enforceReason?: string;
  /** The fullest gauge's fill; `null` when no gauge read. */
  factor: number | null;
  /** The gauge whose fill is the factor. */
  binds: LoadGauge | null;
  gauges: LineLoadGauge[];
  /** Each kind's reservation: its 90th percentile once it has five samples, else its default. */
  reservations: Array<{
    kind: LoadKind;
    bytes: number;
    samples: number;
    measured: boolean;
  }>;
  holds: LineLoadHold[];
}

/** A recorded run as the local loop read its processes. */
export interface LocalRun {
  /** The launch record's id. */
  id: string;
  /** `owner/name`. */
  repo: string;
  target: string;
  action: string;
  /** `alive`: a process of the run runs; `gone`: its processes are gone and no record shows its end; `pending`: no wrapper claimed it yet; `unknown`: a process of it could not be judged from here. */
  processes: "alive" | "gone" | "pending" | "unknown";
  /** Why it is gone or unknown; `null` otherwise. */
  why: string | null;
  /** When the process table was read. */
  readAt: string;
}

/** One repository's sessions as the session runtime listed them for the local loop. */
export interface LocalSessions {
  /** The repository's checkout, as the machine file names it. */
  repo: string;
  readAt: string;
  /** Each agent the runtime lists in the repository's workspaces; `null` when the listing did not read. */
  agents: Array<{ workspace: string; agent: string; state: string }> | null;
  /** Why the listing did not read; absent when it did. */
  unread?: string;
}

/** A tick the local loop asked for, and how the request went. */
export interface LocalWake {
  /** The repository's checkout, as the machine file names it. */
  repo: string;
  why: string;
  /** `woken`, `taken by the waiter already holding the wake`, why it did not record, or `would wake` from a run without `--apply`. */
  outcome: string;
}

/** The local loop's record of the host (`local-view.ts`): for showing and waking, never an input to admitting a launch. */
export interface LocalView {
  version: 1;
  /** When the run that wrote it started reading. */
  readAt: string;
  /** How often the loop runs, as the machine file sets it. */
  intervalMs: number;
  /** Each gauge's fill and the gauge that binds, read by the reader the tick's load factor uses; or why the host was not read. */
  load:
    | {
        readAt: string;
        factor: number | null;
        binds: LoadGauge | null;
        gauges: LineLoadGauge[];
      }
    | { readAt: string; unread: string };
  /** Why the newest tick's line did not read, when it did not: no launch held for load is woken then. */
  lineUnread?: string;
  /** Each recorded run that holds its stage or whose end no record shows yet. */
  runs: LocalRun[];
  sessions: LocalSessions[];
  /** The ticks this run asked for. */
  wakes: LocalWake[];
  /** Each condition a tick was woken for, with when: a condition wakes once while it holds. */
  woke: Record<string, string>;
}

/** The hub's health summary, shown beside its enrolled hosts on a hub-sourced dashboard. */
export interface HubHealth {
  at: string;
  class: "green" | "degraded" | "stale" | "red";
  jobs: Array<{
    job: string;
    class: string;
    lastRunAt: string | null;
    consecutiveFailures: number;
  }>;
  feeds: Array<{
    feed: string;
    ageMs: number | null;
    class: "green" | "stale";
  }>;
  thresholds: Array<{
    signal: string;
    class: "green" | "degraded" | "red";
    value: number | null;
    detail: string;
  }>;
  sinks: Array<{
    sink: string;
    set: boolean;
    class: "green" | "degraded";
    lastCode: string | null;
  }>;
  changes: {
    held: Record<string, number>;
    wakeups: number;
    cursorsExpired: number;
  };
  /** Set when the viewer may read only some repositories: the hub's own jobs, sinks and counts were left out, and their empty lists and zeros say nothing. */
  withheld?: true;
}
