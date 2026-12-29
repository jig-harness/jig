/**
 * The local loop's reading of this host: what `jig dispatch local` reads
 * and writes as the **local view** (`local-view-store.ts`), every value
 * stamped with the time it was read.
 *
 * - **Gauges.** Each gauge's fill and the gauge that binds, read by the
 *   reader the tick's load factor uses under the act lock (`tick-load.ts`),
 *   without recording samples. The forge's gauge is the balance the
 *   machine's budget record holds from the last answer, when an answer
 *   updated it within a minute; the loop asks the forge nothing.
 * - **Runs.** Each recorded run that holds its stage, or whose processes
 *   are gone while no record shows its end, judged from the launch records
 *   and the process table as the tick judges them (`readLaunches`).
 * - **Sessions.** Each machine-file repository's workspaces and agents, as
 *   the session runtime lists them.
 *
 * From the same reading come the conditions a tick would act on
 * (`local-wakes.ts`): a run whose processes are gone and whose end no
 * record shows; an interactive session whose agent the runtime reports
 * finished while its launch record stays open, which the tick then ends
 * (`settleAgents`); and a launch the newest tick held for load that the
 * gauges, judged as the tick judges a held launch before its tracker
 * reads (`holdsBefore`), would now let start.
 *
 * Nothing here calls outside the host, writes a launch record, a receipt or
 * a ledger row, or reserves headroom: the view is for showing and waking,
 * and a tick under the act lock reads the gauges again itself.
 */
import { attempt } from "../../shared/outcome.ts";
import { githubBalances } from "../../shared/outbound/github-budget.ts";
import { currentMs, isoFromMs } from "../../shared/time.ts";
import { stateRoot } from "../receipts.ts";
import { agentOf } from "./actions/pickup-hold.ts";
import { hostCodexOptIn } from "./accounts.ts";
import type {
  LineLoadHold,
  LineSnapshot,
  LocalRun,
  LocalSessions,
  LocalView,
} from "./dashboard-contract.ts";
import { readHostDrivers } from "./host-drivers.ts";
import {
  isInteractive,
  type LaunchState,
  type ReadRecord,
  readLaunches,
  targetOf,
} from "./launches.ts";
import { readLine } from "./line-store.ts";
import { holdsBefore, type LoadState, loadReport } from "./load.ts";
import { readAccountWeights } from "./local-weights.ts";
import type { Condition } from "./local-wakes.ts";
import { localLoopOf } from "./local-loop-config.ts";
import type { MachineConfig } from "./machine-config.ts";
import {
  RUNNING_STATES,
  type SessionsReport,
  type SessionRuntime,
} from "./runtime/port.ts";
import { readTickLoad } from "./tick-load.ts";
import { recordedBudget, type TickBudget } from "./tick-reads.ts";

/** What one reading of the host gives: the view without its wakes, and what a tick would act on. */
export interface LocalReading {
  view: Omit<LocalView, "wakes" | "woke">;
  conditions: Condition[];
}

export interface LocalReadDeps {
  runtime: SessionRuntime;
  root?: string;
  nowMs?: () => number;
}

/** A run's processes as the view shows them; `null` for a run that ended. */
function processesOf(
  state: LaunchState,
): Pick<LocalRun, "processes" | "why"> | null {
  switch (state.kind) {
    case "ended":
      return null;
    case "pending":
      return { processes: "pending", why: null };
    case "alive":
      return { processes: "alive", why: null };
    case "died":
      return { processes: "gone", why: state.reason };
    case "unknown":
      if (state.liveProcess !== undefined)
        return { processes: "alive", why: state.reason };
      return {
        processes:
          state.unjudged === true || state.wallUnrecorded === true
            ? "unknown"
            : "gone",
        why: state.reason,
      };
  }
}

/** Whether a record shows the run's end: the tick's ended row, or an exit the wrapper wrote. */
function endShown({ record, state }: ReadRecord): boolean {
  return (
    record.endedAt !== undefined ||
    (state.kind === "unknown" && state.wallUnrecorded === true)
  );
}

/** Each run the view shows: those that hold their stage, and those gone with no end recorded. */
function runsOf(
  records: readonly ReadRecord[],
  readAt: string,
): Array<{ run: LocalRun; read: ReadRecord }> {
  return records.flatMap((read) => {
    const facts = processesOf(read.state);
    if (facts === null) return [];
    if (facts.processes === "gone" && endShown(read)) return [];
    const { record } = read;
    return [
      {
        read,
        run: {
          id: record.id,
          repo: record.repo,
          target: targetOf(record),
          action: record.action,
          ...facts,
          readAt,
        },
      },
    ];
  });
}

/** The machine-file repository a checkout path is, when it is one. */
function machinePath(machine: MachineConfig, path: string): string | null {
  return machine.repositories.some((r) => r.path === path) ? path : null;
}

/** A run whose processes are gone and whose end no record shows: its repository's tick records the end. */
function goneConditions(
  machine: MachineConfig,
  runs: ReturnType<typeof runsOf>,
): Condition[] {
  return runs.flatMap(({ run, read }) => {
    const repo = machinePath(machine, read.record.repoPath);
    if (repo === null || run.processes !== "gone") return [];
    return [
      {
        key: `run:${run.id}`,
        repo,
        why: `${run.target}'s run is gone with no end recorded (${run.why ?? "its processes ended"})`,
      },
    ];
  });
}

/** An interactive session whose agent the runtime reports finished while its record stays open. */
function endedSessions(
  machine: MachineConfig,
  records: readonly ReadRecord[],
  listings: ReadonlyMap<string, SessionsReport>,
): Condition[] {
  return records.flatMap(({ record, state }) => {
    const repo = machinePath(machine, record.repoPath);
    if (repo === null || state.kind !== "alive") return [];
    if (!isInteractive(record) || record.agentId === null) return [];
    const sessions = listings.get(repo);
    const found =
      sessions === undefined ? undefined : agentOf(sessions, record.agentId);
    if (found === undefined || RUNNING_STATES.has(found.agent.state)) return [];
    return [
      {
        key: `session:${record.id}`,
        repo,
        why: `${targetOf(record)}'s session ended (${found.agent.state}) while its launch record is open`,
      },
    ];
  });
}

/** The checkout of the repository `slug` names on the line, when the machine file lists it. */
function pathOfSlug(
  machine: MachineConfig,
  line: LineSnapshot,
  slug: string,
): string | null {
  const entry = line.repos.find((r) => r.slug === slug || r.lastSlug === slug);
  return entry === undefined ? null : machinePath(machine, entry.path);
}

/**
 * Whether the gauges read now would let a held launch start. Under
 * enforcement it is judged as the tick judges a launch before its tracker
 * reads, on a copy of the reading, so the judgment reserves nothing;
 * without it, a launch is held only by a gauge its caller names, which must
 * read under its line.
 */
function letsStart(load: LoadState, hold: LineLoadHold): boolean {
  if (!load.settings.enforce) {
    const fill = loadReport(load).gauges.find(
      (g) => g.gauge === hold.gauge,
    )?.fill;
    return fill !== undefined && fill !== null && fill < 1;
  }
  const copy: LoadState = { ...load, holds: [] };
  return holdsBefore(copy, hold.kind, hold.repo, hold.target) === null;
}

/** A launch the newest tick held for load that the gauges read now would let start. */
function loadConditions(
  machine: MachineConfig,
  line: LineSnapshot | null,
  load: LoadState | null,
): Condition[] {
  if (line === null || load === null || line.load === undefined) return [];
  return line.load.holds.flatMap((hold) => {
    if (!hold.held) return [];
    const repo = pathOfSlug(machine, line, hold.repo);
    if (repo === null) return [];
    if (!letsStart(load, hold)) return [];
    return [
      {
        key: `load:${hold.repo}:${hold.target}`,
        repo,
        why: `${hold.target} waits on the ${hold.gauge} gauge, which is back under its line`,
        again: { afterMs: machine.intervalMs, seenAt: line.startedAt },
      },
    ];
  });
}

/** The forge's balance the machine's budget record holds from a recent answer; the loop asks the forge nothing. */
function localBudget(nowMs: number): TickBudget {
  const held = attempt("unread", "the budget record does not read", () =>
    recordedBudget(nowMs, githubBalances()),
  );
  if (held.ok && held.value !== null) return held.value;
  return {
    unreadable: held.ok
      ? "no answer updated the budget record in the last minute, and the local loop asks the forge nothing"
      : held.failure.reason,
  };
}

/** The gauges, read as the tick's load factor reads them, without recording samples. */
function readGauges(
  machine: MachineConfig,
  records: ReadRecord[],
  nowMs: number,
): { state: LoadState | null; view: LocalView["load"] } {
  const readAt = isoFromMs(nowMs);
  const load = readTickLoad({
    machine,
    records,
    budget: localBudget(nowMs),
    codexOptIn: hostCodexOptIn(),
    nowMs,
    sample: false,
    weights: readAccountWeights(machine.accounts),
    drivers: readHostDrivers(),
  });
  if (!load.ok)
    return { state: null, view: { readAt, unread: load.failure.reason } };
  const report = loadReport(load.value);
  return {
    state: load.value,
    view: {
      readAt,
      factor: report.factor,
      binds: report.binds,
      gauges: report.gauges,
    },
  };
}

/** Each repository's sessions, as the runtime lists them; one host-wide listing where the runtime keeps one. */
async function readSessions(
  machine: MachineConfig,
  records: readonly ReadRecord[],
  runtime: SessionRuntime,
  now: () => number,
): Promise<{ listings: Map<string, SessionsReport>; view: LocalSessions[] }> {
  const read = runtime.sessionsOnce?.() ?? runtime.sessions.bind(runtime);
  const listings = new Map<string, SessionsReport>();
  const view: LocalSessions[] = [];
  for (const { path } of machine.repositories) {
    const slug = records.find((r) => r.record.repoPath === path)?.record.repo;
    const report = await read(
      { path, slug: slug ?? "", defaultBranch: "" },
      { keys: null, branchPattern: "", pullRequests: [] },
    ).catch((error: unknown) => ({
      ok: false as const,
      source: runtime.name,
      reason: error instanceof Error ? error.message : String(error),
    }));
    listings.set(path, report);
    view.push(sessionsView(path, report, isoFromMs(now())));
  }
  return { listings, view };
}

function sessionsView(
  repo: string,
  report: SessionsReport,
  readAt: string,
): LocalSessions {
  if (!report.ok) return { repo, readAt, agents: null, unread: report.reason };
  return {
    repo,
    readAt,
    agents: report.workspaces.flatMap((w) =>
      w.agents.map((a) => ({ workspace: w.path, agent: a.id, state: a.state })),
    ),
  };
}

/** One reading of this host: the view and the conditions a tick would act on. */
export async function readLocal(
  machine: MachineConfig,
  deps: LocalReadDeps,
): Promise<LocalReading> {
  const now = deps.nowMs ?? currentMs;
  const root = deps.root ?? stateRoot();
  const readAt = isoFromMs(now());
  const { records } = await readLaunches(root);
  const runs = runsOf(records, isoFromMs(now()));
  const gauges = readGauges(machine, records, now());
  const sessions = await readSessions(machine, records, deps.runtime, now);
  const line = readLine(root);
  return {
    view: {
      version: 1,
      readAt,
      intervalMs: localLoopOf(machine).intervalMs,
      load: gauges.view,
      runs: runs.map(({ run }) => run),
      sessions: sessions.view,
      ...(line.ok ? {} : { lineUnread: line.failure.reason }),
    },
    conditions: [
      ...goneConditions(machine, runs),
      ...endedSessions(machine, records, sessions.listings),
      ...loadConditions(machine, line.ok ? line.value : null, gauges.state),
    ],
  };
}
