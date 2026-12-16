/**
 * Semaphore-bounded parallel brief execution pool for `jig worker run`,
 * owning slot-lease acquisition, parent signal cancellation, spend reservation
 * cleanup, and deduplicated worktree/lease teardown.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  MachineAccount,
  MachineConfig,
} from "../dispatch/lib/machine-config.ts";
import { registerSignalHandler } from "../shared/cleanup.ts";
import { swallow } from "../shared/errors.ts";
import { cancelTrackedProcesses } from "../shared/proc.ts";
import { currentMs } from "../shared/time.ts";
import {
  type ActiveReservation,
  executeBrief,
  settleOrReleaseReservation,
} from "./execute.ts";
import {
  type LeaseHandle,
  readActiveLeases,
  readDispatchSlots,
  tryAcquireLease,
} from "./leases.ts";
import type { AdmittedRolePlan } from "./policy.ts";
import { releaseAllSessionLocks } from "./session-reuse.ts";
import { removePatchWorktree } from "./tree.ts";
import type { RefusalCode, WorkerBriefResult, WorkerMode } from "./types.ts";

export interface WorkerRunContext {
  /** The turn budget known so far: the flag, then the admitted role's. */
  maxTurns: number | null | undefined;
  runId: string;
  runDir: string;
  inboxDir: string;
  outboxDir: string;
  stateDir: string;
  dispatchRoot: string;
  runStartMs: number;
  startedAt: string;
  role: string;
  mode: WorkerMode;
  targetDir: string;
  keep: boolean;
  parentSession: string | null;
  reworkTag: string | null;
  briefIds: string[];
  briefPaths: string[];
  /** The redacted `--context-file` text, shared by every brief; null without the flag. */
  context: string | null;
  /** The validated `--session-key`; null without the flag. */
  sessionKey: string | null;
}

export interface PoolEntry {
  brief: WorkerBriefResult;
  account: MachineAccount | null;
  secrets: readonly string[];
  preSpawnRefusal?: { code: RefusalCode; reason: string };
}

export function makeUnspawnedBriefResult(params: {
  id: string;
  briefPath: string;
  inboxPath: string;
  outboxDir: string;
  status: "refused" | "failed";
  role: string;
  mode: WorkerMode;
  wallMs: number;
  treeClean: boolean | null;
  parentSession: string | null;
  maxTurns: number | null;
  error: string;
  sessionKey?: string | null;
}): WorkerBriefResult {
  return {
    id: params.id,
    brief_path: params.briefPath,
    inbox_path: params.inboxPath,
    outbox_md: join(params.outboxDir, `${params.id}.md`),
    outbox_json: join(params.outboxDir, `${params.id}.json`),
    status: params.status,
    role: params.role,
    mode: params.mode,
    account: null,
    provider: null,
    harness: null,
    model: null,
    exit_code: null,
    latency_ms: null,
    wall_ms: params.wallMs,
    tree_clean: params.treeClean,
    touched_files: [],
    patch_path: null,
    usage: "unavailable",
    tokens: { input: null, cache_write: null, cache_read: null, output: null },
    cost_micros: null,
    num_turns: null,
    max_turns: params.maxTurns,
    hit_turn_cap: false,
    cited_paths: [],
    parent_session: params.parentSession,
    error: params.error,
    question: null,
    context_attached: false,
    session:
      params.sessionKey == null
        ? null
        : {
            key: params.sessionKey,
            reused: false,
            recorded: false,
            note: null,
          },
  };
}

function buildCapacityRefusalEntry(
  ctx: WorkerRunContext,
  briefId: string,
  briefPath: string,
  inboxPath: string,
  reason: string,
): PoolEntry {
  const outboxMd = join(ctx.outboxDir, `${briefId}.md`);
  writeFileSync(outboxMd, `Worker refused: ${reason}\n`, { mode: 0o600 });
  return {
    brief: makeUnspawnedBriefResult({
      id: briefId,
      briefPath,
      inboxPath,
      outboxDir: ctx.outboxDir,
      status: "refused",
      role: ctx.role,
      mode: ctx.mode,
      wallMs: Math.max(0, currentMs() - ctx.runStartMs),
      treeClean: ctx.mode === "inplace" ? null : true,
      parentSession: ctx.parentSession,
      maxTurns: ctx.maxTurns ?? null,
      error: reason,
      sessionKey: ctx.sessionKey,
    }),
    account: null,
    secrets: [],
    preSpawnRefusal: { code: "capacity-exhausted", reason },
  };
}

function createWorktreeRemover(
  repoRoot: string,
  activeWorktrees: Set<string>,
): (worktreePath: string) => Promise<boolean> {
  const inflightRemovals = new Map<string, Promise<boolean>>();
  return (worktreePath: string) => {
    const existing = inflightRemovals.get(worktreePath);
    if (existing !== undefined) return existing;
    const promise = removePatchWorktree(repoRoot, worktreePath).then(
      (removed) => {
        if (removed) activeWorktrees.delete(worktreePath);
        return removed;
      },
    );
    inflightRemovals.set(worktreePath, promise);
    return promise;
  };
}

type SlotClaim =
  | { ok: true; lease: LeaseHandle }
  | { ok: false; reason: string };

export async function runBriefPool(params: {
  ctx: WorkerRunContext;
  plan: AdmittedRolePlan;
  machineConfig: MachineConfig;
  tools: readonly string[] | null;
  effectiveTimeoutMs: number;
  maxTurns: number | null;
  inboxPaths: readonly string[];
  briefTexts: readonly string[];
  profiles: ReadonlyMap<string, string>;
  baseEnv: Record<string, string | undefined>;
}): Promise<{
  entries: Array<PoolEntry | undefined>;
  allWorktreesRemoved: boolean;
}> {
  const {
    ctx,
    plan,
    machineConfig,
    tools,
    effectiveTimeoutMs,
    maxTurns,
    inboxPaths,
    briefTexts,
    baseEnv,
  } = params;
  const { repoRoot, repo } = plan.repoContext;
  const abortController = new AbortController();
  const activeWorktrees = new Set<string>();
  const activeLeases = new Set<LeaseHandle>();
  const activeReservations = new Set<ActiveReservation>();
  const removeWorktree = createWorktreeRemover(repoRoot, activeWorktrees);

  const waiters: Array<() => void> = [];
  // Counts releases, so one that lands while a claim is being verified is seen before waiting.
  let releases = 0;
  const notifySlotReleased = () => {
    releases++;
    while (waiters.length > 0) waiters.shift()?.();
  };

  const unregisterSignal = registerSignalHandler(async () => {
    abortController.abort();
    notifySlotReleased();
    await cancelTrackedProcesses();
    for (const res of [...activeReservations]) {
      settleOrReleaseReservation(res);
      activeReservations.delete(res);
    }
    for (const wt of [...activeWorktrees]) {
      try {
        await removeWorktree(wt);
      } catch (error) {
        swallow(error, "signal cleanup of ephemeral worktree failed");
      }
    }
    for (const lease of [...activeLeases]) {
      lease.release();
      activeLeases.delete(lease);
    }
    releaseAllSessionLocks();
  });

  const concurrencyLimit = Math.max(
    1,
    Math.min(
      ctx.briefPaths.length,
      plan.hostMaxConcurrency,
      plan.roleMaxConcurrency,
      Math.max(1, plan.availableSlots),
    ),
  );
  const accountsByName = new Map(
    plan.admittedAccounts.map((account) => [account.name, account]),
  );
  const entries: Array<PoolEntry | undefined> = new Array(
    ctx.briefPaths.length,
  );
  let nextIndex = 0;
  let inFlight = 0;
  let allWorktreesRemoved = true;
  let latestDispatchHeld = plan.dispatchHeldByAccount;
  let needsDispatchRefresh = false;

  const waitForSlotRelease = (): Promise<void> =>
    new Promise<void>((resolveWait) => {
      waiters.push(resolveWait);
    });

  const refreshDispatchIfNeeded = async (): Promise<string | null> => {
    if (!needsDispatchRefresh) return null;
    const refreshed = await readDispatchSlots(
      machineConfig.accounts,
      ctx.dispatchRoot,
    );
    if (refreshed.unreadable) {
      return (
        refreshed.unreadableReason ??
        "dispatcher state.sqlite became unreadable while acquiring slot"
      );
    }
    latestDispatchHeld = refreshed.heldByAccount;
    return null;
  };

  /**
   * Publish-then-verify against the dispatcher: it writes its launch record and
   * then reads the leases, so a launch recorded since the read above shows now
   * and this lease steps aside.
   */
  const verifyLeaseAgainstDispatch = async (
    lease: LeaseHandle,
  ): Promise<
    { kind: "ok" } | { kind: "retry" } | { kind: "stop"; reason: string }
  > => {
    const verified = await readDispatchSlots(
      machineConfig.accounts,
      ctx.dispatchRoot,
    );
    if (verified.unreadable) {
      lease.release();
      return {
        kind: "stop",
        reason:
          verified.unreadableReason ??
          "dispatcher state.sqlite became unreadable while acquiring slot",
      };
    }
    const leases = readActiveLeases(ctx.stateDir);
    if (leases.unreadable !== undefined) {
      lease.release();
      return { kind: "stop", reason: leases.unreadable };
    }
    const mine = lease.record.account;
    const limit = plan.admittedAccounts.find((a) => a.name === mine);
    const used =
      (verified.heldByAccount.get(mine) ?? 0) +
      (leases.byAccount.get(mine) ?? 0);
    if (limit === undefined || used <= limit.maxPerAccount)
      return { kind: "ok" };
    lease.release();
    latestDispatchHeld = verified.heldByAccount;
    if (inFlight === 0) {
      return {
        kind: "stop",
        reason: `account '${mine}' max_per_account reached by a dispatch launch recorded while the lease was taken`,
      };
    }
    return { kind: "retry" };
  };

  const tryAcquireOnce = async (
    briefId: string,
  ): Promise<SlotClaim | "retry"> => {
    const refreshError = await refreshDispatchIfNeeded();
    if (refreshError !== null) return { ok: false, reason: refreshError };
    if (abortController.signal.aborted)
      return { ok: false, reason: "run interrupted before brief started" };
    needsDispatchRefresh = true;
    const attempt = tryAcquireLease({
      stateDir: ctx.stateDir,
      runId: ctx.runId,
      briefId,
      role: ctx.role,
      candidates: plan.admittedAccounts,
      hostMaxConcurrency: plan.hostMaxConcurrency,
      roleMaxConcurrency: plan.roleMaxConcurrency,
      dispatchHeldByAccount: latestDispatchHeld,
    });
    if (!attempt.ok) {
      return attempt.kind === "unreadable" || inFlight === 0
        ? { ok: false, reason: attempt.reason }
        : "retry";
    }
    // Cleanup owns the lease before the verify yields, so an interrupt releases it.
    activeLeases.add(attempt.lease);
    const verified = await verifyLeaseAgainstDispatch(attempt.lease);
    if (verified.kind !== "ok" || abortController.signal.aborted) {
      activeLeases.delete(attempt.lease);
      attempt.lease.release();
      if (verified.kind === "stop")
        return { ok: false, reason: verified.reason };
      // An interrupted run leaves the retry to `acquireSlot`, which refuses it.
      return "retry";
    }
    // Increment inFlight synchronously after the verify so sibling slot loops
    // see an in-flight worker instead of racing to refuse.
    inFlight++;
    return { ok: true, lease: attempt.lease };
  };

  const acquireSlot = async (briefId: string): Promise<SlotClaim> => {
    while (!abortController.signal.aborted) {
      const seen = releases;
      const step = await tryAcquireOnce(briefId);
      if (step !== "retry") return step;
      if (releases === seen) await waitForSlotRelease();
    }
    return { ok: false, reason: "run interrupted before brief started" };
  };

  const runBriefAt = async (idx: number): Promise<void> => {
    const briefId = ctx.briefIds[idx] as string;
    const briefPath = ctx.briefPaths[idx] as string;
    const inboxPath = inboxPaths[idx] as string;
    const briefText = briefTexts[idx] as string;
    const claimed = await acquireSlot(briefId);
    if (!claimed.ok) {
      entries[idx] = buildCapacityRefusalEntry(
        ctx,
        briefId,
        briefPath,
        inboxPath,
        claimed.reason,
      );
      return;
    }
    const { lease } = claimed;
    const account =
      accountsByName.get(lease.record.account) ?? plan.primaryAccount;
    try {
      const outcome = await executeBrief({
        runId: ctx.runId,
        briefId,
        briefPath,
        inboxPath,
        briefText,
        context: ctx.context,
        sessionKey: ctx.sessionKey,
        stateDir: ctx.stateDir,
        profile: params.profiles.get(account.name),
        runDir: ctx.runDir,
        outboxDir: ctx.outboxDir,
        role: ctx.role,
        roleConfig: plan.roleConfig,
        mode: ctx.mode,
        tools,
        timeoutMs: effectiveTimeoutMs,
        maxTurns,
        repoRoot,
        targetDir: ctx.targetDir,
        repo,
        account,
        machine: machineConfig,
        lease,
        parentSession: ctx.parentSession,
        abortSignal: abortController.signal,
        baseEnv,
        dispatchRoot: ctx.dispatchRoot,
        activeWorktrees,
        activeReservations,
        removeWorktree,
      });
      if (!outcome.worktreeRemoved) allWorktreesRemoved = false;
      entries[idx] = {
        brief: outcome.result,
        account: outcome.account,
        secrets: outcome.secrets,
        ...(outcome.preSpawnRefusal === undefined
          ? {}
          : { preSpawnRefusal: outcome.preSpawnRefusal }),
      };
    } finally {
      activeLeases.delete(lease);
      lease.release();
      inFlight--;
      notifySlotReleased();
    }
  };

  const runSlotLoop = async () => {
    while (true) {
      const idx = nextIndex++;
      if (idx >= ctx.briefPaths.length) return;
      await runBriefAt(idx);
    }
  };

  try {
    await Promise.all(
      Array.from({ length: concurrencyLimit }, () => runSlotLoop()),
    );
  } finally {
    unregisterSignal[Symbol.dispose]();
  }
  return { entries, allWorktreesRemoved };
}
