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
  const notifySlotReleased = () => {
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

  const acquireSlot = async (briefId: string): Promise<SlotClaim> => {
    while (!abortController.signal.aborted) {
      if (needsDispatchRefresh) {
        const refreshed = await readDispatchSlots(
          machineConfig.accounts,
          ctx.dispatchRoot,
        );
        if (refreshed.unreadable) {
          return {
            ok: false,
            reason:
              refreshed.unreadableReason ??
              "dispatcher state.sqlite became unreadable while acquiring slot",
          };
        }
        latestDispatchHeld = refreshed.heldByAccount;
      }
      if (abortController.signal.aborted) break;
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
      if (attempt.ok) {
        // Increment inFlight and track lease synchronously before yielding so
        // sibling slot loops see an in-flight worker instead of racing to refuse.
        activeLeases.add(attempt.lease);
        inFlight++;
        return { ok: true, lease: attempt.lease };
      }
      if (attempt.kind === "unreadable" || inFlight === 0) {
        return { ok: false, reason: attempt.reason };
      }
      await new Promise<void>((resolveWait) => {
        waiters.push(resolveWait);
      });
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
