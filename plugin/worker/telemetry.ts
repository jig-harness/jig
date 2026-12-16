/**
 * Structured worker telemetry (`~/.local/state/jig/workers/telemetry.jsonl`,
 * atomic `O_APPEND`), usage/cost extraction with never-a-false-zero semantics,
 * and best-effort `pass_usage` + `provider_pass` settlement when present.
 */
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { MachineAccount } from "../dispatch/lib/machine-config.ts";
import {
  type PassOutcome,
  type PassUsageRow,
  recordPassUsage,
  type UsageRead,
} from "../dispatch/lib/pass-usage.ts";
import { launchUsageRead } from "../dispatch/lib/provider-usage.ts";
import { releaseOf } from "../dispatch/lib/release.ts";
import { closeStateDb, statePath } from "../dispatch/lib/state.ts";
import { stateRoot as dispatchStateRoot } from "../dispatch/receipts.ts";
import { codex } from "../shared/agent-harness/codex.ts";
import { harnessNamed } from "../shared/agent-harness/index.ts";
import { opencode } from "../shared/agent-harness/opencode.ts";
import { swallow } from "../shared/errors.ts";
import { settlePass } from "../shared/outbound/provider-budget.ts";
import {
  type PassCost,
  passCost,
  type PassUsage,
} from "../shared/outbound/provider-cost.ts";
import { isoFromMs } from "../shared/time.ts";
import { redactWorkerText } from "./env.ts";
import { accountHarnessName, accountProviderName } from "./policy.ts";
import {
  PARENT_CACHE_TTL_MS,
  type WorkerBriefResult,
  type WorkerStatus,
  type WorkerTelemetryRecord,
  type WorkerTokens,
  workerStateRoot,
} from "./types.ts";

function telemetryFilePath(stateDir = workerStateRoot()): string {
  return join(stateDir, "telemetry.jsonl");
}

export interface UsageAccounting {
  usage: UsageRead;
  tokens: WorkerTokens;
  costMicros: number | null;
  cost: PassCost | null;
  model: string | null;
  rawUsage: PassUsage | null;
}

const UNAVAILABLE_TOKENS: WorkerTokens = {
  input: null,
  cache_write: null,
  cache_read: null,
  output: null,
};

function readRawHarnessUsage(input: {
  account: MachineAccount;
  claudeUsage: PassUsage | null;
  stdout: string;
  stderr: string;
  startedAtIso: string;
}): PassUsage | null {
  if (input.claudeUsage !== null) return input.claudeUsage;
  if (input.account.vendor === opencode.name) {
    const parsed = harnessNamed(opencode.name)?.usage(input.stdout);
    return parsed?.ok ? parsed.value : null;
  }
  if (input.account.vendor === codex.name) {
    const session =
      harnessNamed(codex.name)?.sessionIdIn(
        `${input.stderr}\n${input.stdout}`,
      ) ?? null;
    if (session === null) return null;
    return launchUsageRead(
      {
        vendor: codex.name,
        configDir: input.account.configDir,
        createdAt: input.startedAtIso,
      },
      [session],
    ).usage;
  }
  return null;
}

/**
 * Derive normalized token counts, `usage` completeness, and `costMicros`
 * (never a false zero: `null` when unavailable or unpriced) from harness
 * stdout/transcript output.
 */
export function accountWorkerUsage(input: {
  account: MachineAccount;
  configuredModel: string | null;
  claudeUsage: PassUsage | null;
  stdout: string;
  stderr: string;
  startedAtIso: string;
}): UsageAccounting {
  const rawUsage = readRawHarnessUsage(input);
  const resolvedModel = rawUsage?.model ?? input.configuredModel ?? null;
  if (rawUsage === null) {
    return {
      usage: "unavailable",
      tokens: { ...UNAVAILABLE_TOKENS },
      costMicros: null,
      cost: null,
      model: resolvedModel,
      rawUsage: null,
    };
  }

  const tokens: WorkerTokens =
    rawUsage.tokens !== undefined
      ? {
          input: rawUsage.tokens.input,
          cache_write: rawUsage.tokens.cacheWrite,
          cache_read: rawUsage.tokens.cacheRead,
          output: rawUsage.tokens.output,
        }
      : {
          input: rawUsage.inputTokens,
          cache_write: null,
          cache_read: null,
          output: rawUsage.outputTokens,
        };
  const usageRead: UsageRead =
    rawUsage.tokens !== undefined ? "complete" : "partial";
  const provider = input.account.provider;
  if (provider === undefined) {
    return {
      usage: usageRead,
      tokens,
      costMicros: null,
      cost: null,
      model: resolvedModel,
      rawUsage,
    };
  }

  const cost = passCost(rawUsage, provider.billing, provider.models);
  return {
    usage: usageRead,
    tokens,
    costMicros: cost.costMicros,
    cost,
    model: resolvedModel,
    rawUsage,
  };
}

function outcomeOfStatus(
  status: WorkerStatus,
  exitCode: number | null,
): PassOutcome {
  if (status === "timeout") return "timed-out";
  if (status === "ok" || status === "blocked") return "succeeded";
  return exitCode === null ? "signalled" : "failed";
}

/**
 * Append one redacted telemetry JSONL record atomically via `O_APPEND`.
 * Errors are swallowed so telemetry failures never mask worker outcomes.
 */
export function appendWorkerTelemetry(
  record: WorkerTelemetryRecord,
  options: { stateDir?: string; secrets?: readonly string[] } = {},
): boolean {
  const file = telemetryFilePath(options.stateDir);
  const secrets = options.secrets ?? [];
  const line = `${redactWorkerText(JSON.stringify(record), secrets)}\n`;
  let fd: number | null = null;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    fd = openSync(
      file,
      constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND,
      0o600,
    );
    writeSync(fd, line);
    return true;
  } catch (error) {
    swallow(error, "worker telemetry record could not be appended");
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch (error) {
        swallow(error, "worker telemetry fd could not be closed");
      }
    }
  }
}

interface UsageSettlementInput {
  launchId: string;
  repo: string;
  role: string;
  account: MachineAccount;
  brief: WorkerBriefResult;
  accounting: UsageAccounting;
  reservedMicros: number;
  nowMs: number;
  dispatchRoot?: string;
}

function settleProviderSpendBestEffort(input: UsageSettlementInput): boolean {
  const provider = input.account.provider;
  if (
    provider === undefined ||
    provider.billing !== "pay-per-token" ||
    provider.spendCap === null
  )
    return true;
  try {
    const cost = input.accounting.cost;
    const source = cost?.source ?? "unknown";
    return settlePass(
      {
        launch: input.launchId,
        costMicros:
          source === "unknown"
            ? (cost?.reportedMicros ?? null)
            : (cost?.costMicros ?? null),
        source,
        model: input.brief.model,
        inputTokens: input.accounting.rawUsage?.inputTokens ?? null,
        outputTokens: input.accounting.rawUsage?.outputTokens ?? null,
        zone: provider.spendCap.timezone,
        at: input.nowMs,
      },
      {
        launch: input.launchId,
        account: input.account.identity,
        provider: provider.provider,
        stage: `Worker:${input.role}`,
        item: null,
        repository: input.repo.toLowerCase(),
        reservedMicros: input.reservedMicros,
      },
    );
  } catch (error) {
    swallow(error, "worker provider budget settlement failed");
    return false;
  }
}

function recordDispatchPassUsageBestEffort(input: UsageSettlementInput): void {
  const dispatchRoot = input.dispatchRoot ?? dispatchStateRoot();
  if (!existsSync(statePath(dispatchRoot))) return;
  const provider = input.account.provider;
  const billing: PassUsageRow["billing"] =
    provider === undefined ? "subscription" : provider.billing;
  let release: string | null = null;
  try {
    release = releaseOf() ?? null;
  } catch (error) {
    swallow(error, "worker plugin release could not be read");
  }
  try {
    recordPassUsage(
      {
        launch: input.launchId,
        repo: input.repo.toLowerCase(),
        stage: `worker:${input.role}`,
        account: input.account.name,
        accountKind: provider === undefined ? "subscription" : "provider",
        harness: input.account.vendor,
        model: input.brief.model,
        usage: input.brief.usage,
        inputTokens: input.brief.tokens.input,
        cacheWriteTokens: input.brief.tokens.cache_write,
        cacheReadTokens: input.brief.tokens.cache_read,
        outputTokens: input.brief.tokens.output,
        subagentTokens: null,
        subagentRoles: null,
        billing,
        costMicros: billing === "subscription" ? null : input.brief.cost_micros,
        durationMs: input.brief.latency_ms ?? input.brief.wall_ms,
        outcome: outcomeOfStatus(input.brief.status, input.brief.exit_code),
        exitCode: input.brief.exit_code,
        recordedAt: isoFromMs(input.nowMs),
        release,
        skillVariant: null,
        routeAgent: null,
        routeTier: null,
        routeModel: null,
        routeEffort: null,
        delegation: null,
        delegatedRole: null,
      },
      dispatchRoot,
    );
  } catch (error) {
    swallow(error, "worker pass_usage row could not be recorded");
  } finally {
    try {
      closeStateDb(dispatchRoot);
    } catch (error) {
      swallow(error, "worker dispatch state db close failed");
    }
  }
}

/**
 * Best-effort settlement into `provider_pass` (for capped provider accounts)
 * and `pass_usage` (only when dispatcher `state.sqlite` already exists; never
 * creates or migrates a new `state.sqlite`). Returns whether spend settlement
 * succeeded (or was not needed).
 */
export function recordWorkerUsageBestEffort(
  input: UsageSettlementInput,
): boolean {
  const settled = settleProviderSpendBestEffort(input);
  recordDispatchPassUsageBestEffort(input);
  return settled;
}

/** Build a telemetry JSONL record from a brief result and run metadata. */
export function buildTelemetryRecord(input: {
  runId: string;
  repo: string;
  runWallMs: number;
  parentSession: string | null;
  reworkTag: string | null;
  parallel: number;
  nowMs: number;
  brief: WorkerBriefResult;
  account: MachineAccount | null;
}): WorkerTelemetryRecord {
  const { brief, account } = input;
  return {
    ts: isoFromMs(input.nowMs),
    run_id: input.runId,
    brief_id: brief.id,
    role: brief.role,
    mode: brief.mode,
    account: brief.account ?? account?.name ?? null,
    provider:
      brief.provider ??
      (account !== null ? accountProviderName(account) : null),
    harness:
      brief.harness ?? (account !== null ? accountHarnessName(account) : null),
    model: brief.model,
    repo: input.repo,
    status: brief.status,
    latency_ms: brief.latency_ms,
    wall_ms: brief.wall_ms,
    run_wall_ms: input.runWallMs,
    parent_cache_ttl_exceeded:
      Math.max(input.runWallMs, brief.wall_ms) >= PARENT_CACHE_TTL_MS,
    parent_session: input.parentSession,
    rework_tag: input.reworkTag,
    parallel: input.parallel,
    exit_code: brief.exit_code,
    num_turns: brief.num_turns,
    max_turns: brief.max_turns,
    hit_turn_cap: brief.hit_turn_cap,
    tree_clean: brief.tree_clean,
    cited_paths: brief.cited_paths,
    usage: brief.usage,
    input_tokens: brief.tokens.input,
    cache_write_tokens: brief.tokens.cache_write,
    cache_read_tokens: brief.tokens.cache_read,
    output_tokens: brief.tokens.output,
    cost_micros: brief.cost_micros,
    context_attached: brief.context_attached,
    session_key_used: brief.session !== null,
    session_reused: brief.session?.reused === true,
  };
}
