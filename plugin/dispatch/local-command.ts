/**
 * `jig dispatch local [--apply] [--json]`: one run of the local loop
 * (`lib/local-view.ts`). It reads this host only (the gauges, each recorded
 * run's processes, the session runtime's sessions) and prints the local
 * view and the ticks it would wake. With `--apply` it writes the view to
 * the state database (`lib/local-view-store.ts`) and wakes, under the wake
 * rule, the tick of each repository where it saw what a tick would act on
 * (`lib/local-wakes.ts`), naming `local` as what started that tick. Its own
 * timer runs it every `local_loop.interval` (`install.ts`).
 *
 * Under that timer the run is the woken ticks' waiter itself, as the change
 * probe is: the scheduler ends whatever a job leaves running. While it waits
 * it reads the host again every interval and writes the view, so the
 * dashboard's view stays fresh; what those readings would wake waits for the
 * next run. Once the woken ticks end it reads the host again, so the view it
 * leaves is the newest. With `--apply` and `local_loop: false` it reads,
 * writes and wakes nothing, and says so; an applying run with nothing to
 * wake prints nothing unless `--json` asks for the view. One applying run at a time holds `local/lock` under the
 * dispatcher's state directory; another finds it held and does nothing.
 *
 * It makes no call outside the host and writes no launch record, receipt
 * or ledger row: the view is for showing and waking, never an input to
 * admitting a launch.
 */
import { formatJson } from "../shared/json-out.ts";
import { join } from "node:path";
import { ExitError } from "../shared/cli.ts";
import { USAGE_EXIT } from "../shared/command-line.ts";
import type { Outcome } from "../shared/outcome.ts";
import { currentMs, isoFromMs } from "../shared/time.ts";
import { releaseHolder, takeHolder } from "../shared/wake.ts";
import type { LocalView, LocalWake } from "./lib/dashboard-contract.ts";
import { factorText } from "./lib/load.ts";
import { localLoopOf, localRoot } from "./lib/local-loop-config.ts";
import { type LocalReading, readLocal } from "./lib/local-view.ts";
import { readLocalView, writeLocalView } from "./lib/local-view-store.ts";
import {
  nextWoke,
  type PlannedWake,
  plannedWakes,
  wouldWake,
} from "./lib/local-wakes.ts";
import { type MachineConfig, machineConfigPath } from "./lib/machine-config.ts";
import { orcaRuntime } from "./lib/runtime/orca.ts";
import type { SessionRuntime } from "./lib/runtime/port.ts";
import { processRuntime } from "./lib/runtime/process.ts";
import { wakeHere } from "./probe-command.ts";
import { stateRoot } from "./receipts.ts";

/** What started a tick the local loop woke, on its receipt. */
const LOCAL_STARTER = "local";

/** Exit when a view was not written or a wake did not record: the report is printed, each reason on standard error, the job fails. */
const LOCAL_UNKEPT_EXIT = 1;

export interface LocalOptions {
  apply: boolean;
  json: boolean;
}

/** What a run reads and wakes through; each is replaceable where a test counts it. */
export interface LocalDeps {
  runtime: SessionRuntime;
  /** Wake the tick of the checkout at `path`, waiting for it; a failure is a wake that did not record. */
  wake: (path: string, reason: string) => Promise<Outcome<string, "failed">>;
  root: string;
  nowMs: () => number;
}

function runtimeOf(machine: MachineConfig): SessionRuntime {
  return machine.runtime === "process"
    ? processRuntime(machine)
    : orcaRuntime(machine);
}

function defaults(machine: MachineConfig): LocalDeps {
  return {
    runtime: runtimeOf(machine),
    wake: (path, reason) => wakeHere(path, reason, LOCAL_STARTER),
    root: stateRoot(),
    nowMs: currentMs,
  };
}

/** The view's gauges in words: the load factor and the gauge that binds, or why they did not read. */
function loadLine(view: LocalView): string {
  return "unread" in view.load
    ? `the gauges did not read: ${view.load.unread}`
    : factorText(view.load);
}

/** A repository's sessions in words. */
function sessionsLine(s: LocalView["sessions"][number]): string {
  if (s.agents === null)
    return `  ${s.repo}: sessions did not read (${s.unread ?? "no reason given"})`;
  const agents = s.agents.map((a) => `, ${a.agent} ${a.state}`).join("");
  return `  ${s.repo}: ${s.agents.length} agent(s)${agents}`;
}

/** The view as one line per fact, for a person and the scheduler's log. */
function formatLocal(view: LocalView): string {
  const lines = [`local view read at ${view.readAt}: ${loadLine(view)}`];
  for (const run of view.runs) {
    const why = run.why === null ? "" : ` — ${run.why}`;
    lines.push(
      `  ${run.repo} ${run.target} (${run.action}): ${run.processes}${why}`,
    );
  }
  lines.push(...view.sessions.map(sessionsLine));
  if (view.lineUnread !== undefined)
    lines.push(
      `  the tick's line did not read, so no launch held for load is woken: ${view.lineUnread}`,
    );
  if (view.wakes.length === 0) lines.push("  nothing to wake");
  for (const wake of view.wakes)
    lines.push(`  wake ${wake.repo}: ${wake.why} — ${wake.outcome}`);
  return lines.join("\n");
}

/**
 * Print `view`: as JSON, or in lines. An applying run with nothing to wake
 * prints nothing in lines, so the scheduler's log of a timer that runs every
 * few seconds grows only when the loop woke a tick.
 */
function print(options: LocalOptions, view: LocalView): void {
  if (options.json) console.log(formatJson(view));
  else if (!options.apply || view.wakes.length > 0)
    console.log(formatLocal(view));
}

/** Print a successful no-op in the requested representation. */
function skipped(options: LocalOptions, reason: string): void {
  if (options.json) console.log(JSON.stringify({ skipped: true, reason }));
  else console.log(reason);
}

/** The view a reading writes, with the wakes it asked for and what it keeps of what was woken. */
function viewOf(
  reading: LocalReading,
  wakes: LocalWake[],
  woke: Record<string, string>,
): LocalView {
  return { ...reading.view, wakes, woke };
}

/** Each planned wake asked for, in parallel; the keys whose wake recorded, and how each went. */
async function wakeAll(
  planned: readonly PlannedWake[],
  wake: LocalDeps["wake"],
): Promise<{ recorded: string[]; wakes: LocalWake[]; unrecorded: string[] }> {
  const results = await Promise.all(
    planned.map(async (p) => ({
      planned: p,
      result: await wake(p.repo, `local: ${p.why}`),
    })),
  );
  return {
    recorded: results.flatMap(({ planned: p, result }) =>
      result.ok ? p.keys : [],
    ),
    wakes: results.map(({ planned: p, result }) => ({
      repo: p.repo,
      why: p.why,
      outcome: result.ok ? result.value : result.failure.reason,
    })),
    unrecorded: results.flatMap(({ planned: p, result }) =>
      result.ok
        ? []
        : [
            `the wake of ${p.repo} did not record: ${result.failure.reason}; the next run wakes it again`,
          ],
    ),
  };
}

/**
 * Read the host again every `intervalMs` until `done` settles, writing each
 * view with the wakes asked for and what was woken that still holds; a
 * condition seen meanwhile wakes at the next run.
 */
async function refreshWhile<T>(
  done: Promise<T>,
  machine: MachineConfig,
  deps: LocalDeps,
  carried: () => { wakes: LocalWake[]; woke: Record<string, string> },
  problems: string[],
): Promise<T> {
  const intervalMs = localLoopOf(machine).intervalMs;
  let settled = false;
  const result = done.finally(() => {
    settled = true;
  });
  while (!settled) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = new Promise((resolve) => {
      timer = setTimeout(resolve, intervalMs);
    });
    await Promise.race([result, tick]);
    clearTimeout(timer);
    if (settled) break;
    const reading = await readLocal(machine, deps);
    const { wakes, woke } = carried();
    const written = writeLocalView(
      viewOf(reading, wakes, nextWoke(reading.conditions, woke, [], "")),
      deps.root,
      "the local view was not written while the woken ticks ran",
    );
    // Said once, however many intervals it failed in.
    if (!written.ok && !problems.includes(written.failure.reason))
      problems.push(written.failure.reason);
  }
  return result;
}

/** One applying run under the loop's lock: write the view, wake, and write what the wakes did. */
async function applyOnce(
  machine: MachineConfig,
  deps: LocalDeps,
  reading: LocalReading,
  planned: PlannedWake[],
  woke: Record<string, string>,
): Promise<{ view: LocalView; problems: string[] }> {
  const nowIso = isoFromMs(deps.nowMs());
  const keys = planned.flatMap((p) => p.keys);
  const asked = planned.map(({ repo, why }) => ({
    repo,
    why,
    outcome: "asked",
  }));
  const first = viewOf(
    reading,
    asked,
    nextWoke(reading.conditions, woke, keys, nowIso),
  );
  const written = writeLocalView(first, deps.root);
  if (!written.ok) return { view: first, problems: [written.failure.reason] };
  if (planned.length === 0) return { view: first, problems: [] };
  const problems: string[] = [];
  const done = await refreshWhile(
    wakeAll(planned, deps.wake),
    machine,
    deps,
    () => ({ wakes: first.wakes, woke: first.woke }),
    problems,
  );
  // The host as it is now, after the woken ticks: the views written while
  // they ran are newer than `reading`, and a run they settled is no longer gone.
  const latest = await readLocal(machine, deps);
  const last = viewOf(
    latest,
    done.wakes,
    nextWoke(latest.conditions, woke, done.recorded, nowIso),
  );
  const rewritten = writeLocalView(last, deps.root);
  if (!rewritten.ok) problems.push(rewritten.failure.reason);
  return { view: last, problems: [...problems, ...done.unrecorded] };
}

/** What the previous run's view woke, with when; none, said on standard error, when that view does not read. */
function previousWoke(root: string): Record<string, string> {
  const previous = readLocalView(root);
  if (previous.ok) return previous.value?.woke ?? {};
  console.error(
    `jig dispatch local: the last run's view does not read, so every condition wakes again: ${previous.failure.reason}`,
  );
  return {};
}

/** One run of the local loop over `machine`, printed; `deps` replaces the runtime, the wake, the state directory or the clock. */
export async function localMain(
  options: LocalOptions,
  machine: MachineConfig | null,
  given: Partial<LocalDeps> = {},
): Promise<number> {
  if (machine === null)
    throw new ExitError(
      USAGE_EXIT,
      `jig dispatch local needs the machine file ${machineConfigPath()}: the repositories it reads are the ones that file dispatches`,
    );
  if (options.apply && !localLoopOf(machine).enabled) {
    skipped(
      options,
      `the local loop is off: local_loop is false in ${machineConfigPath()}`,
    );
    return 0;
  }
  const deps = { ...defaults(machine), ...given };
  const lock = join(localRoot(deps.root), "lock");
  if (options.apply && !takeHolder(lock)) {
    skipped(
      options,
      "another local loop run is running, so this one did nothing",
    );
    return 0;
  }
  try {
    const reading = await readLocal(machine, deps);
    if (reading.view.lineUnread !== undefined)
      console.error(
        `jig dispatch local: the tick's line did not read: ${reading.view.lineUnread}`,
      );
    const woke = previousWoke(deps.root);
    const planned = plannedWakes(reading.conditions, woke, deps.nowMs());
    if (!options.apply) {
      print(options, viewOf(reading, wouldWake(planned), woke));
      return 0;
    }
    const { view, problems } = await applyOnce(
      machine,
      deps,
      reading,
      planned,
      woke,
    );
    print(options, view);
    for (const problem of problems)
      console.error(`jig dispatch local: ${problem}`);
    return problems.length === 0 ? 0 : LOCAL_UNKEPT_EXIT;
  } finally {
    if (options.apply) releaseHolder(lock);
  }
}
