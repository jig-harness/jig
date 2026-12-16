/**
 * The local loop's record of the host (`local-view.ts`), shared by the
 * dashboard server and its page (`dashboard-contract.ts`). Types only, so
 * the page's bundle takes nothing from the server's code.
 */
import type { LineLoadGauge, LoadGauge } from "./dashboard-contract.ts";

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
