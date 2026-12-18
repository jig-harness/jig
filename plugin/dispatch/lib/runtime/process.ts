/** A local session runtime whose runs are witnessed by process identity. */
import type { HolderPolicy } from "../../../shared/orca-workspace/holder.ts";
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import {
  detachedCarriers,
  holdersIn,
  scanCwds,
  type AsyncProbeRun,
  type CwdScan,
} from "../../../shared/process-cwd.ts";
import {
  HOOK_TIMEOUT_MS,
  HOOK_WORKTREE_ENV,
  realPath,
} from "../../../shared/worktree-hooks.ts";
import {
  judge,
  thisHost,
  type ProcessIdentity,
} from "../../../shared/liveness.ts";
import {
  processTable,
  type ProcessRow,
} from "../../../shared/process-table.ts";
import {
  CREATE_HOOK_CLAIM,
  CREATE_HOOK_MARK,
  CREATE_HOOK_STARTED,
} from "../../../shared/orca-workspace/hooks.ts";
import { parseGitWorktreeList } from "../../../shared/orca-workspace/git.ts";
import { run } from "../../../shared/proc.ts";
import { localProbe } from "./local-probe.ts";
import { readLaunches, type ReadRecord } from "../launches.ts";
import { failureText } from "../../../shared/failure-text.ts";
import { verifyPullRequestWorkspace } from "./orca-pr-workspace.ts";
import { orcaEndRun } from "./orca-end-run.ts";
import { orcaCommandOrInstalled } from "../../../shared/orca.ts";
import {
  listingOnce,
  orcaOwned,
  orcaVerdict,
  orcaWorktreeListing,
  type OrcaListing,
} from "./process-orca.ts";
import {
  marksIn,
  type AgentSession,
  type SessionRuntime,
  type SessionsReader,
  type SessionsReport,
} from "./port.ts";
import { retireProcessJob } from "./process-service.ts";
import { branchTargets } from "./branch-targets.ts";
import { launchProcess } from "./process-launch.ts";
import { processOpen } from "./process-workspaces.ts";
import type { ProcessSettings } from "./process-environment.ts";
import { errnoCode, swallow } from "../../../shared/errors.ts";
import { attempt } from "../../../shared/outcome.ts";
import { currentMs, parseMs } from "../../../shared/time.ts";

const SOURCE = "git worktree list and dispatcher launch records";
const BINDING = {
  ok: false as const,
  reason: "the process runtime runs headless sessions only",
};

/** A run's recorded processes: the wrapper's claim, its supervisor and its stage child. */
export function identities(read: Pick<ReadRecord, "state">): ProcessIdentity[] {
  if (!("process" in read.state) || read.state.process === null) return [];
  const claim = read.state.process;
  return [
    claim,
    claim.supervision?.supervisor,
    claim.supervision?.child,
  ].filter((member): member is ProcessIdentity => member != null);
}

/** A run's recorded processes as `rows` judge them: the live pids, and whether any could not be judged. */
export function membersOf(
  read: Pick<ReadRecord, "state">,
  rows: ProcessRow[] | null,
) {
  const here = thisHost();
  const judged = identities(read).map((identity) => ({
    identity,
    live: judge(identity, rows, here),
  }));
  return {
    uncertain: judged.some(({ live }) => !live.ok),
    alive: judged
      .filter(({ live }) => live.ok && live.value.state === "alive")
      .map(({ identity }) => identity.pid),
  };
}

/** `roots` and every process descended from them in `rows`. */
export function descendants(
  rows: ProcessRow[],
  roots: Set<number>,
): Set<number> {
  const known = new Set(roots);
  let changed: boolean;
  do {
    changed = false;
    for (const { pid, ppid } of rows) {
      if (known.has(pid) || !known.has(ppid)) continue;
      known.add(pid);
      changed = true;
    }
  } while (changed);
  return known;
}

function activity(records: ReadRecord[], rows: ProcessRow[] | null) {
  const agents: AgentSession[] = [];
  const known = new Set<number>();
  let uncertain = false;
  for (const read of records) {
    const { alive, uncertain: unreadable } = membersOf(read, rows);
    uncertain ||= unreadable || read.state.kind === "unknown";
    if (alive.length === 0) continue;
    for (const pid of alive) known.add(pid);
    agents.push({
      id: read.record.id,
      agentType: read.record.vendor,
      state: "working",
      since: parseMs(read.record.createdAt),
    });
  }
  return { agents, known: descendants(rows ?? [], known), uncertain };
}

/** The worktree's git directory, read from its `.git` file or directory. */
function gitDirectory(tree: string): string | null {
  const dot = join(tree, ".git");
  try {
    if (statSync(dot).isDirectory()) return dot;
    const line = readFileSync(dot, "utf8").trim();
    if (!line.startsWith("gitdir:")) return null;
    const dir = line.slice("gitdir:".length).trim();
    return isAbsolute(dir) ? dir : resolve(tree, dir);
  } catch (error) {
    swallow(error, "the worktree's git directory is unreadable");
    return null;
  }
}

/**
 * The latest moment, in seconds since the epoch, a process the tree's create
 * hook started can have started. Once the hook has run, its mark's time ends
 * the window exactly: nothing the hook started began after it finished.
 * While a hook runs, its recorded start plus its time limit bounds it.
 * Work started later may have inherited the marker from another process.
 */
function preparationEndsAt(tree: string): number {
  const dir = gitDirectory(tree);
  if (dir === null) return 0;
  const started = attempt(
    "tree-unreadable",
    "the create hook's start time",
    () => statSync(join(dir, CREATE_HOOK_CLAIM, CREATE_HOOK_STARTED)).mtimeMs,
  );
  const finished = attempt(
    "tree-unreadable",
    "the create hook's completion time",
    () => statSync(join(dir, CREATE_HOOK_MARK)).mtimeMs,
  );
  if (finished.ok) return finished.value / 1000 + 2;
  if (errnoCode(finished.failure.cause) !== "ENOENT") {
    swallow(
      finished.failure.cause,
      "the create hook's completion time is unreadable",
    );
    return 0;
  }
  if (!started.ok && errnoCode(started.failure.cause) !== "ENOENT")
    swallow(
      started.failure.cause,
      "the create hook's start time is unreadable",
    );
  return started.ok ? (started.value + HOOK_TIMEOUT_MS) / 1000 + 2 : 0;
}

/** Carrier answers that arrive after the scan's deadline leave holders occupied. */
type CarrierProbe = AsyncProbeRun & { unavailableReason: () => string | null };

function carrierProbe(
  probe: AsyncProbeRun,
  deadline: number,
  signal?: AbortSignal,
): CarrierProbe {
  const unavailable = { status: -1, stdout: "", stderr: "" };
  let unavailableReason: string | null = null;
  const run: CarrierProbe = async (argv, cwd) => {
    const left = deadline - currentMs();
    if (left <= 0 || signal?.aborted) {
      unavailableReason ??=
        "the carrier probe reached the runtime scan deadline";
      return unavailable;
    }
    const { promise, resolve: stop } =
      Promise.withResolvers<typeof unavailable>();
    const onAbort = () => stop(unavailable);
    const timer = setTimeout(onAbort, left);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const read = await Promise.race([probe(argv, cwd, left / 1000), promise]);
      if (currentMs() >= deadline || signal?.aborted) {
        unavailableReason ??=
          "the carrier probe reached the runtime scan deadline";
        return unavailable;
      }
      return read;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  };
  run.unavailableReason = () => {
    const reason = unavailableReason;
    unavailableReason = null;
    return reason;
  };
  return run;
}

/**
 * How many of the processes working in `tree` the runtime cannot account
 * for: every one but a run's recorded processes and their descendants
 * (`known`), and those a worktree hook run for this tree left behind: a
 * process with no controlling terminal whose environment names the tree
 * under `HOOK_WORKTREE_ENV`, the dispatcher's own preparation of it. A
 * process with a terminal, or one that did not keep the environment it
 * started with, still counts. A listing that does not read counts as one.
 *
 * A process Orca's terminal host or chat-session host owns (`orcaOwned`) is
 * judged by Orca's row for the tree instead, when Orca lists it whole: the
 * row's terminal count stands in for those processes and its agents join the
 * workspace's. With no usable row they count as any other process does.
 */
async function unaccounted(
  run: CarrierProbe,
  scan: CwdScan,
  tree: string,
  known: Set<number>,
  rows: ProcessRow[] | null,
  orcaRead: () => Promise<Record<string, unknown> | string>,
): Promise<{
  count: number;
  reason: string | null;
  agents: AgentSession[];
}> {
  const holders = holdersIn(scan, tree);
  if ("unknown" in holders)
    return { count: 1, reason: holders.unknown, agents: [] };
  const unknown = holders.pids.filter((pid) => !known.has(Number(pid)));
  const prepared = await detachedCarriers(
    run,
    unknown,
    `${HOOK_WORKTREE_ENV}=${realPath(tree)}`,
    preparationEndsAt(tree),
  );
  const left = unknown.filter((pid) => !prepared.has(pid));
  const carrierReason = run.unavailableReason();
  const owned =
    rows === null
      ? new Set<number>()
      : orcaOwned(rows, left.map(Number), new Set(holders.pids.map(Number)));
  if (owned.size === 0)
    return { count: left.length, reason: carrierReason, agents: [] };
  const verdict = orcaVerdict(await orcaRead(), tree);
  if (!verdict.ok)
    return {
      count: left.length,
      reason: [carrierReason, verdict.reason]
        .filter((value): value is string => value !== null)
        .join("; "),
      agents: [],
    };
  return {
    count: left.length - owned.size + verdict.unverifiable,
    reason: carrierReason,
    agents: verdict.agents,
  };
}

async function describeWorkspace(
  tree: { path: string; branch?: string | null },
  records: ReadRecord[],
  rows: ProcessRow[] | null,
  join: Parameters<SessionRuntime["sessions"]>[1],
  carriers: CarrierProbe,
  scan: CwdScan,
  orcaRead: () => Promise<Record<string, unknown> | string>,
  signal: AbortSignal | undefined,
) {
  const inTree = records.filter(
    ({ record }) =>
      record.workspace !== null &&
      resolve(record.workspace.path) === resolve(tree.path),
  );
  const act = activity(inTree, rows);
  const unknown = await unaccounted(
    carriers,
    scan,
    tree.path,
    act.known,
    rows,
    orcaRead,
  );
  const branch = tree.branch ?? "";
  const targets = await branchTargets(branch, join, tree.path, signal);
  const comment = inTree
    .map(({ record }) => record.mark ?? "")
    .filter(Boolean)
    .join("\n");
  return {
    id: tree.path,
    path: tree.path,
    branch,
    prs: targets.prs,
    items: targets.items,
    agents: [...act.agents, ...unknown.agents],
    unverifiableTerminals:
      unknown.count +
      (act.uncertain ? 1 : 0) +
      (targets.unverifiableReason === undefined ? 0 : 1),
    ...(unknown.reason === null && targets.unverifiableReason === undefined
      ? {}
      : {
          unverifiableReason: [unknown.reason, targets.unverifiableReason]
            .filter(
              (value): value is string => value !== null && value !== undefined,
            )
            .join("; "),
        }),
    comment,
    unread: null,
    name: marksIn(comment).at(-1)?.name ?? branch,
  };
}

export { localProbe };

interface HostSnapshot {
  launches(): Promise<Awaited<ReturnType<typeof readLaunches>>>;
  rows(): Promise<ProcessRow[] | null>;
  scan(signal?: AbortSignal): Promise<CwdScan>;
  orca(signal?: AbortSignal): () => Promise<Record<string, unknown> | string>;
}

function memo<T>(read: () => Promise<T>): () => Promise<T> {
  let once: Promise<T> | null = null;
  return () => {
    once ??= read();
    return once;
  };
}

/** Await a shared host-wide promise while letting one caller's abort return without failing siblings. */
async function raceAbort<T>(
  read: () => Promise<T>,
  signal?: AbortSignal,
): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (signal?.aborted) return { aborted: true };
  const pending = read();
  if (signal === undefined) return { aborted: false, value: await pending };
  void pending.catch(() => undefined);
  let onAbort: () => void = () => undefined;
  const stopped = new Promise<{ aborted: true }>((done) => {
    onAbort = () => done({ aborted: true });
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([
      pending.then((value) => ({ aborted: false as const, value })),
      stopped,
    ]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/** `probe` is the process scan and `orcaListing` Orca's workspace listing, both replaceable where a test counts them. */
export function processRuntime(
  machine: {
    process?: ProcessSettings;
    runtimeTimeoutMs: number;
    workspaceTimeoutMs: number;
    holders?: HolderPolicy;
  },
  probe: AsyncProbeRun = localProbe(
    Math.max(1, Math.ceil(machine.runtimeTimeoutMs / 1000)),
  ),
  orcaListing: OrcaListing = orcaWorktreeListing,
): SessionRuntime {
  const timeoutSec = Math.max(1, Math.ceil(machine.runtimeTimeoutMs / 1000));
  const sessionsFrom = async (
    host: HostSnapshot,
    repo: Parameters<SessionRuntime["sessions"]>[0],
    join: Parameters<SessionRuntime["sessions"]>[1],
    signal?: AbortSignal,
  ): Promise<SessionsReport> => {
    const no = (reason: string) => ({
      ok: false as const,
      source: SOURCE,
      reason,
    });
    if (signal?.aborted) return no("the session listing was stopped");
    try {
      const listed = await run(
        ["git", "-C", repo.path, "worktree", "list", "--porcelain", "-z"],
        { timeoutSec, ...(signal === undefined ? {} : { signal }) },
      );
      if (signal?.aborted) return no("the session listing was stopped");
      if (listed.code !== 0) return no("git could not list the worktrees");
      const worktrees = parseGitWorktreeList(listed.stdout);
      if (worktrees.length === 0)
        return no("git listed no worktrees for the clone");
      const [launchesResult, rowsResult] = await Promise.all([
        raceAbort(host.launches, signal),
        raceAbort(host.rows, signal),
      ]);
      if (launchesResult.aborted || rowsResult.aborted)
        return no("the session listing was stopped");
      const launches = launchesResult.value;
      const rows = rowsResult.value;
      if (launches.unreadable.length > 0)
        return no(`a launch record does not read: ${launches.unreadable[0]}`);
      const records = launches.records.filter(
        ({ record }) =>
          record.runtime === "process" && record.repo === repo.slug,
      );
      // One scan answers every worktree: a scan per worktree would block
      // the event loop for as many spawns as the host has worktrees.
      const deadline = currentMs() + machine.runtimeTimeoutMs;
      const carriers = carrierProbe(probe, deadline, signal);
      const scanResult = await raceAbort(() => host.scan(signal), signal);
      if (scanResult.aborted) return no("the session listing was stopped");
      const scan = scanResult.value;
      const orcaRead = host.orca(signal);
      const workspaces = [];
      for (const tree of worktrees) {
        if (signal?.aborted) return no("the session listing was stopped");
        const workspace = await describeWorkspace(
          tree,
          records,
          rows,
          join,
          carriers,
          scan,
          orcaRead,
          signal,
        );
        if (signal?.aborted) return no("the session listing was stopped");
        workspaces.push(workspace);
      }
      return { ok: true, source: SOURCE, workspaces };
    } catch (error) {
      return no(failureText(error));
    }
  };
  const singleShotHost = (): HostSnapshot => ({
    launches: () => readLaunches(),
    rows: () => processTable(),
    scan: (signal) =>
      scanCwds(probe, { signal, deadlineMs: machine.runtimeTimeoutMs }),
    orca: (signal) => listingOnce(orcaListing, timeoutSec, signal),
  });
  return {
    name: "process",
    interactiveBinding: BINDING,
    sessions: (repo, join, signal) =>
      sessionsFrom(singleShotHost(), repo, join, signal),
    sessionsOnce(): SessionsReader {
      const sharedLaunches = memo(() => readLaunches());
      const sharedRows = memo(() => processTable());
      const sharedScan = memo(() =>
        scanCwds(probe, { deadlineMs: machine.runtimeTimeoutMs }),
      );
      const sharedOrca = listingOnce(orcaListing, timeoutSec);
      const sharedHost: HostSnapshot = {
        launches: sharedLaunches,
        rows: sharedRows,
        scan: () => sharedScan(),
        orca: (signal) => async () => {
          const result = await raceAbort(sharedOrca, signal);
          return result.aborted ? "orca worktree ps was stopped" : result.value;
        },
      };
      return (repo, join, signal) =>
        sessionsFrom(sharedHost, repo, join, signal);
    },
    openWorkspace: (repo, target) =>
      processOpen(repo, target, machine.workspaceTimeoutMs, machine.holders),
    verifyWorkspace: (repo, ws, target, timeoutMs) =>
      verifyPullRequestWorkspace(
        repo.path,
        ws.path,
        target.pr,
        target.head,
        Math.min(
          machine.workspaceTimeoutMs,
          timeoutMs ?? machine.workspaceTimeoutMs,
        ),
        repo.slug,
        target.previous,
      ),
    launch: (ws, stage, account, token, _sessionId, timeoutMs) =>
      launchProcess(
        ws,
        stage,
        account,
        token,
        machine.process ?? { envKeep: [] },
        Math.min(
          timeoutMs ?? machine.runtimeTimeoutMs,
          machine.runtimeTimeoutMs,
        ),
      ),
    async notify() {
      return {
        ok: false,
        refused: true,
        detail: "the dashboard lists the cause on the process runtime",
      };
    },
    async steer() {
      return { ok: false, refused: true, detail: BINDING.reason };
    },
    async retire() {
      return { ok: true, nothingLeft: true, detail: "no notices workspace" };
    },
    async endRun(run, timeoutMs, signal) {
      if (run.runtime !== "process")
        return orcaEndRun(
          run,
          orcaCommandOrInstalled(process.env),
          timeoutMs ?? machine.runtimeTimeoutMs,
          undefined,
          signal,
        );
      if (signal?.aborted)
        return { ok: false, detail: "the process lookup was stopped" };
      const [launches, rows] = await Promise.all([
        readLaunches(),
        processTable(),
      ]);
      const read = launches.records.find(({ record }) => record.id === run.id);
      if (read === undefined)
        return { ok: false, detail: "the run's process record did not read" };
      const live = membersOf(read, rows);
      if (live.alive.length > 0)
        return {
          ok: false,
          outlived: true,
          detail: `run outlived its exit with live processes: ${live.alive.join(", ")}`,
        };
      if (live.uncertain)
        return {
          ok: false,
          detail: "the run's process identities could not be verified",
        };
      if (signal?.aborted)
        return { ok: false, detail: "the process lookup was stopped" };
      const cleanup = await retireProcessJob(
        run.id,
        Math.max(1, Math.ceil((timeoutMs ?? machine.runtimeTimeoutMs) / 1000)),
        [],
        signal,
      );
      return cleanup === null
        ? {
            ok: true,
            nothingLeft: true,
            detail: "no recorded run process is alive",
          }
        : { ok: false, retry: true, detail: cleanup };
    },
  };
}
