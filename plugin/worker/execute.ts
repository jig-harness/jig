/**
 * Executes a single worker brief: stages its ephemeral worktree (in `patch`
 * mode), reserves spend cap room if capped, resolves credentials & isolated
 * harness environment, spawns the worker detached in its own process group
 * with hard timeout + POSIX `timeout -k` backstop, captures redacted output
 * (preserving partial output on timeout), exports patches against the base
 * commit, and tears down reservations/worktrees/forwarders/leases
 * unconditionally in `finally`.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { providerLaunchOf } from "../dispatch/lib/accounts.ts";
import { withheldNames } from "../dispatch/lib/credential-env.ts";
import type {
  MachineAccount,
  MachineConfig,
} from "../dispatch/lib/machine-config.ts";
import { spendOf } from "../dispatch/lib/provider-spend.ts";
import { removeLaunchTranscripts } from "../dispatch/lib/provider-transcripts.ts";
import { StageStream } from "../dispatch/lib/stream-redact.ts";
import { resolvedModelFor } from "../dispatch/lib/worker-profiles.ts";
import type { WorkerRoleConfig } from "../dispatch/lib/workers-config.ts";
import { claudeCode } from "../shared/agent-harness/claude-code.ts";
import { harnessNamed } from "../shared/agent-harness/index.ts";
import { opencode } from "../shared/agent-harness/opencode.ts";
import { swallow } from "../shared/errors.ts";
import {
  givePassBack,
  reservePass,
  settleOpenReservation,
} from "../shared/outbound/provider-budget.ts";
import { microsOf } from "../shared/outbound/provider-money.ts";
import { run } from "../shared/proc.ts";
import { currentMs, isoFromMs } from "../shared/time.ts";
import { prepareWorkerLaunch, redactWorkerText } from "./env.ts";
import type { LeaseHandle } from "./leases.ts";
import { accountHarnessName, accountProviderName } from "./policy.ts";
import {
  accountWorkerUsage,
  recordWorkerUsageBestEffort,
  type UsageAccounting,
} from "./telemetry.ts";
import {
  buildHarnessCommand,
  buildWorkerPrompt,
  deadlinePrefix,
  extractCitedPaths,
  hasReadOnlyShell,
  type OpenCodeParsed,
  parseBlockedResponse,
  parseClaudeJsonOutput,
  parseOpenCodeOutput,
} from "./tools.ts";
import {
  createPatchWorktree,
  type EphemeralWorktree,
  exportWorktreePatch,
} from "./tree.ts";
import type {
  RefusalCode,
  WorkerBriefResult,
  WorkerMode,
  WorkerStatus,
} from "./types.ts";

export interface ActiveReservation {
  readonly launchId: string;
  readonly reservedMicros: number;
  spawned: boolean;
  settled: boolean;
}

/** Placeholder replaced with the prompt immediately before the worker starts. */
const WORKER_PROMPT_TOKEN = "__JIG_WORKER_PROMPT__";

/**
 * Give back an unspawned spend reservation or settle a spawned-but-unsettled
 * reservation as `unknown` so an interrupted/crashed run never permanently
 * consumes daily cap on future days.
 */
export function settleOrReleaseReservation(
  reservation: ActiveReservation,
): void {
  if (reservation.settled) return;
  try {
    if (reservation.spawned) {
      if (settleOpenReservation(reservation.launchId, currentMs())) {
        reservation.settled = true;
      }
    } else {
      givePassBack(reservation.launchId);
      reservation.settled = true;
    }
  } catch (error) {
    swallow(error, "worker spend reservation teardown failed");
  }
}

export interface BriefExecutionInput {
  runId: string;
  briefId: string;
  briefPath: string;
  inboxPath: string;
  briefText: string;
  profile: string | undefined;
  runDir: string;
  outboxDir: string;
  role: string;
  roleConfig: WorkerRoleConfig;
  mode: WorkerMode;
  tools: readonly string[] | null;
  timeoutMs: number;
  maxTurns: number | null;
  repoRoot: string;
  targetDir: string;
  repo: string;
  account: MachineAccount;
  machine: MachineConfig;
  lease: LeaseHandle;
  parentSession: string | null;
  abortSignal: AbortSignal;
  baseEnv?: Record<string, string | undefined>;
  dispatchRoot?: string;
  /** Shared sets for signal-driven emergency teardown. */
  activeWorktrees: Set<string>;
  activeReservations: Set<ActiveReservation>;
  removeWorktree: (worktreePath: string) => Promise<boolean>;
  prepareLaunch?: typeof prepareWorkerLaunch;
  createWorktree?: typeof createPatchWorktree;
}

export interface BriefExecutionOutcome {
  result: WorkerBriefResult;
  account: MachineAccount;
  secrets: readonly string[];
  worktreeRemoved: boolean;
  preSpawnRefusal?: { code: RefusalCode; reason: string };
}

function writeOutboxMarkdown(
  path: string,
  content: string,
  secrets: readonly string[],
): void {
  const redacted = redactWorkerText(content, secrets);
  const text =
    redacted === "" || redacted.endsWith("\n") ? redacted : `${redacted}\n`;
  writeFileSync(path, text, { mode: 0o600 });
}

function bestEffortRemoveTranscript(
  account: MachineAccount,
  stdout: string,
  stderr: string,
): void {
  if (account.provider === undefined || account.vendor === claudeCode.name)
    return;
  const harness = harnessNamed(account.vendor);
  if (harness === null) return;
  const session = harness.sessionIdIn(`${stderr}\n${stdout}`);
  if (session === null) return;
  const providerLaunch = providerLaunchOf(account);
  if (providerLaunch === undefined) return;
  try {
    removeLaunchTranscripts(
      {
        vendor: account.vendor,
        configDir: account.configDir,
        provider: {
          ...providerLaunch,
          ...(account.provider.model === undefined
            ? {}
            : { model: account.provider.model }),
        },
      },
      [session],
    );
  } catch (error) {
    swallow(error, "worker provider transcript cleanup failed");
  }
}

function createBaseBriefResult(
  input: BriefExecutionInput,
  outboxMd: string,
  outboxJson: string,
  configuredModel: string | null,
): WorkerBriefResult {
  return {
    id: input.briefId,
    brief_path: input.briefPath,
    inbox_path: input.inboxPath,
    outbox_md: outboxMd,
    outbox_json: outboxJson,
    status: "failed",
    role: input.role,
    mode: input.mode,
    account: input.account.name,
    provider: accountProviderName(input.account),
    harness: accountHarnessName(input.account),
    model: configuredModel,
    exit_code: null,
    latency_ms: null,
    wall_ms: 0,
    tree_clean: input.mode === "inplace" ? null : true,
    touched_files: [],
    patch_path: null,
    usage: "unavailable",
    tokens: { input: null, cache_write: null, cache_read: null, output: null },
    cost_micros: null,
    num_turns: null,
    max_turns: input.maxTurns,
    hit_turn_cap: false,
    cited_paths: [],
    parent_session: input.parentSession,
    error: null,
    question: null,
  };
}

function makeRefusedOutcome(
  baseResult: WorkerBriefResult,
  account: MachineAccount,
  outboxMd: string,
  wallStart: number,
  code: RefusalCode,
  reason: string,
): BriefExecutionOutcome {
  const safeReason = redactWorkerText(reason, []);
  writeOutboxMarkdown(outboxMd, `Worker refused: ${safeReason}`, []);
  return {
    result: {
      ...baseResult,
      status: "refused",
      wall_ms: Math.max(0, currentMs() - wallStart),
      error: safeReason,
    },
    account,
    secrets: [],
    worktreeRemoved: true,
    preSpawnRefusal: { code, reason: safeReason },
  };
}

function tryReserveWorkerSpend(
  account: MachineAccount,
  launchId: string,
  role: string,
  repo: string,
  wallStart: number,
): { reservation: ActiveReservation | null; refusedReason?: string } {
  const provider = account.provider;
  if (provider?.billing !== "pay-per-token" || provider.spendCap === null) {
    return { reservation: null };
  }
  const reading = spendOf(account, wallStart);
  const capMicros = reading?.capMicros ?? microsOf(provider.spendCap.daily);
  if (capMicros === null) return { reservation: null };
  const reservedMicros = reading?.reservationMicros ?? 1;
  const okReserve = reservePass({
    launch: launchId,
    account: account.identity,
    provider: provider.provider,
    stage: `Worker:${role}`,
    item: null,
    repository: repo.toLowerCase(),
    reservedMicros,
    zone: provider.spendCap.timezone,
    at: wallStart,
    capMicros,
  });
  if (!okReserve) {
    return {
      reservation: null,
      refusedReason: `${account.name} daily spend cap exhausted before spawn`,
    };
  }
  return {
    reservation: {
      launchId,
      reservedMicros,
      spawned: false,
      settled: false,
    },
  };
}

function extractReadableOutput(
  vendor: string,
  stdout: string,
  claudeParsed: ReturnType<typeof parseClaudeJsonOutput>,
  openCodeParsed: OpenCodeParsed | null,
): string {
  if (vendor === claudeCode.name) {
    return claudeParsed !== null && claudeParsed.result !== ""
      ? claudeParsed.result
      : stdout.trim();
  }
  if (vendor === opencode.name) return openCodeParsed?.text ?? stdout;
  return stdout;
}

interface ClassifiedWorkerOutput {
  status: WorkerStatus;
  error: string | null;
  question: string | null;
  outboxBody: string;
  hitTurnCap: boolean;
}

function classifyTimeoutOutput(
  readable: string,
  stderrTail: string,
  timeoutMs: number,
  aborted: boolean,
  secrets: readonly string[],
  hitTurnCap: boolean,
  maxTurns: number | null,
): ClassifiedWorkerOutput {
  const timeoutSec = Math.max(1, Math.round(timeoutMs / 1000));
  const capped = hitTurnCap;
  const error = aborted
    ? "worker interrupted by parent signal"
    : capped
      ? `worker hit its turn cap${maxTurns === null ? "" : ` (${maxTurns} turns)`}; the harness stopped the session`
      : `no answer within ${timeoutSec}s; worker process group was stopped`;
  const partial = redactWorkerText(readable || stderrTail, secrets).trim();
  const outboxBody =
    partial !== ""
      ? `Worker timed out: ${error}\n\n---\n\n${partial}`
      : `Worker timed out: ${error}`;
  return {
    status: "timeout",
    error,
    question: null,
    outboxBody,
    hitTurnCap: capped,
  };
}

function failureDetailSource(
  ran: Awaited<ReturnType<typeof run>>,
  claudeParsed: ReturnType<typeof parseClaudeJsonOutput>,
  openCodeParsed: OpenCodeParsed | null,
): string {
  if (claudeParsed?.isError === true)
    return claudeParsed.result || claudeParsed.subtype || "error";
  if (openCodeParsed?.isError === true)
    return openCodeParsed.errors.join("; ") || ran.stderrTail;
  return ran.stderrTail || ran.stderr.trim().split("\n").slice(-3).join(" ");
}

function classifyFailedOutput(
  vendor: string,
  ran: Awaited<ReturnType<typeof run>>,
  claudeParsed: ReturnType<typeof parseClaudeJsonOutput>,
  openCodeParsed: OpenCodeParsed | null,
  readable: string,
  secrets: readonly string[],
): ClassifiedWorkerOutput {
  const detail = redactWorkerText(
    failureDetailSource(ran, claudeParsed, openCodeParsed),
    secrets,
  ).slice(0, 1500);
  let error: string;
  if (ran.spawnFailed) {
    error = `could not start ${vendor}: ${detail}`;
  } else if (ran.bufferExceeded) {
    error = `${vendor} was killed for exceeding the output buffer limit${detail !== "" ? `: ${detail}` : ""}`;
  } else {
    error = `${vendor} exited ${ran.code}${detail !== "" ? `: ${detail}` : ""}`;
  }
  const partial = redactWorkerText(readable, secrets).trim();
  const outboxBody =
    partial !== "" && !error.includes(partial)
      ? `Worker failed: ${error}\n\n---\n\n${partial}`
      : `Worker failed: ${error}`;
  return {
    status: "failed",
    error,
    question: null,
    outboxBody,
    hitTurnCap: false,
  };
}

function classifyWorkerOutput(params: {
  vendor: string;
  ran: Awaited<ReturnType<typeof run>>;
  claudeParsed: ReturnType<typeof parseClaudeJsonOutput>;
  openCodeParsed: OpenCodeParsed | null;
  timeoutMs: number;
  abortSignal: AbortSignal;
  secrets: readonly string[];
  maxTurns: number | null;
}): ClassifiedWorkerOutput {
  const {
    vendor,
    ran,
    claudeParsed,
    openCodeParsed,
    timeoutMs,
    abortSignal,
    secrets,
    maxTurns,
  } = params;
  const readable = extractReadableOutput(
    vendor,
    ran.stdout,
    claudeParsed,
    openCodeParsed,
  );
  const hitTurnCap =
    claudeParsed !== null &&
    (claudeParsed.subtype === "error_max_turns" ||
      (claudeParsed.subtype === null &&
        claudeParsed.isError &&
        maxTurns !== null &&
        (claudeParsed.numTurns ?? 0) >= maxTurns));
  if (ran.timedOut || abortSignal.aborted || hitTurnCap) {
    return classifyTimeoutOutput(
      readable,
      ran.stderrTail,
      timeoutMs,
      abortSignal.aborted,
      secrets,
      hitTurnCap,
      maxTurns,
    );
  }
  if (
    ran.spawnFailed ||
    ran.bufferExceeded ||
    ran.code !== 0 ||
    claudeParsed?.isError === true ||
    openCodeParsed?.isError === true
  ) {
    return classifyFailedOutput(
      vendor,
      ran,
      claudeParsed,
      openCodeParsed,
      readable,
      secrets,
    );
  }
  const text = redactWorkerText(readable, secrets);
  const blocked = parseBlockedResponse(text);
  return blocked !== null
    ? {
        status: "blocked",
        error: null,
        question: blocked,
        outboxBody: text,
        hitTurnCap: false,
      }
    : {
        status: "ok",
        error: null,
        question: null,
        outboxBody: text,
        hitTurnCap: false,
      };
}

async function exportBriefPatchIfNeeded(params: {
  mode: WorkerMode;
  worktree: EphemeralWorktree | null;
  aborted: boolean;
  outboxDir: string;
  briefId: string;
  secrets: readonly string[];
  status: WorkerStatus;
  error: string | null;
}): Promise<{
  status: WorkerStatus;
  error: string | null;
  touchedFiles: string[];
  patchPath: string | null;
}> {
  if (params.mode !== "patch" || params.worktree === null || params.aborted) {
    return {
      status: params.status,
      error: params.error,
      touchedFiles: [],
      patchPath: null,
    };
  }
  const exported = await exportWorktreePatch(
    params.worktree.path,
    params.worktree.baseCommit,
  );
  if (exported.ok) {
    const dest = join(params.outboxDir, `${params.briefId}.patch`);
    writeFileSync(
      dest,
      redactWorkerText(exported.value.patch, params.secrets),
      {
        mode: 0o600,
      },
    );
    return {
      status: params.status,
      error: params.error,
      touchedFiles: exported.value.touchedFiles,
      patchPath: dest,
    };
  }
  if (params.status === "ok" || params.status === "blocked") {
    return {
      status: "failed",
      error: `patch export failed: ${exported.failure.reason}`,
      touchedFiles: [],
      patchPath: null,
    };
  }
  swallow(
    exported.failure.cause ?? new Error(exported.failure.reason),
    "patch export failed after worker failure/timeout",
  );
  const exportMsg = `patch export failed: ${exported.failure.reason}`;
  return {
    status: params.status,
    error: params.error ? `${params.error}; ${exportMsg}` : exportMsg,
    touchedFiles: [],
    patchPath: null,
  };
}

function settleBriefAccounting(params: {
  input: BriefExecutionInput;
  launchId: string;
  briefResult: WorkerBriefResult;
  accounting: UsageAccounting;
  reservation: ActiveReservation | null;
  spawnFailed: boolean;
}): void {
  const { input, launchId, briefResult, accounting, reservation, spawnFailed } =
    params;
  if (spawnFailed) {
    // Process never started: give back reservation rather than charging daily cap.
    if (reservation !== null) reservation.spawned = false;
    return;
  }
  const settled = recordWorkerUsageBestEffort({
    launchId,
    repo: input.repo,
    role: input.role,
    account: input.account,
    brief: briefResult,
    accounting,
    reservedMicros: reservation?.reservedMicros ?? 0,
    nowMs: currentMs(),
    ...(input.dispatchRoot === undefined
      ? {}
      : { dispatchRoot: input.dispatchRoot }),
  });
  if (reservation !== null && settled) reservation.settled = true;
}

async function spawnAndCollectBrief(params: {
  input: BriefExecutionInput;
  prepared: Extract<
    Awaited<ReturnType<typeof prepareWorkerLaunch>>,
    { ok: true }
  >["value"];
  execCwd: string;
  worktree: EphemeralWorktree | null;
  reservation: ActiveReservation | null;
  baseResult: WorkerBriefResult;
  configuredModel: string | null;
  launchId: string;
  outboxMd: string;
  wallStart: number;
  startedAtIso: string;
}): Promise<BriefExecutionOutcome> {
  const {
    input,
    prepared,
    execCwd,
    worktree,
    reservation,
    baseResult,
    configuredModel,
    launchId,
    outboxMd,
    wallStart,
    startedAtIso,
  } = params;
  const { account, mode, timeoutMs, abortSignal, outboxDir, briefId } = input;
  const secrets = prepared.secrets;

  const stderrRedactor = new StageStream([...secrets]);
  if (reservation !== null) reservation.spawned = true;
  const spawnStart = currentMs();
  const prompt = buildWorkerPrompt({
    mode,
    tools: input.tools,
    readOnlyShell: hasReadOnlyShell(mode, account.vendor),
    timeoutMs,
    startedMs: spawnStart,
    briefText: input.briefText,
    profile: input.profile,
    maxTurns: input.maxTurns,
  });
  const promptInArgv = prepared.argv.includes(WORKER_PROMPT_TOKEN);
  const argv = promptInArgv
    ? prepared.argv.map((arg) => (arg === WORKER_PROMPT_TOKEN ? prompt : arg))
    : prepared.argv;
  const fullArgv = [...deadlinePrefix(timeoutMs), ...argv];
  const ran = await run(fullArgv, {
    cwd: execCwd,
    env: prepared.env,
    ...(promptInArgv ? {} : { stdin: prompt }),
    timeoutSec: timeoutMs / 1000,
    signal: abortSignal,
    reapGroup: true,
    redactStderr: (chunk, final) => {
      const took = stderrRedactor.take(Buffer.from(chunk)).text;
      return final === true ? took + stderrRedactor.finish().text : took;
    },
  });
  const latencyMs = Math.max(0, currentMs() - spawnStart);

  const claudeParsed =
    account.vendor === claudeCode.name
      ? parseClaudeJsonOutput(ran.stdout)
      : null;
  const openCodeParsed =
    account.vendor === opencode.name ? parseOpenCodeOutput(ran.stdout) : null;
  const accounting: UsageAccounting = accountWorkerUsage({
    account,
    configuredModel,
    claudeUsage: claudeParsed?.usage ?? null,
    stdout: ran.stdout,
    stderr: ran.stderr,
    startedAtIso,
  });
  bestEffortRemoveTranscript(account, ran.stdout, ran.stderr);

  const classified = classifyWorkerOutput({
    vendor: account.vendor,
    ran,
    claudeParsed,
    openCodeParsed,
    timeoutMs,
    abortSignal,
    secrets,
    maxTurns: input.maxTurns,
  });
  const citedPaths = extractCitedPaths(classified.outboxBody);
  const patched = await exportBriefPatchIfNeeded({
    mode,
    worktree,
    aborted: abortSignal.aborted,
    outboxDir,
    briefId,
    secrets,
    status: classified.status,
    error: classified.error,
  });
  writeOutboxMarkdown(outboxMd, classified.outboxBody, secrets);

  const briefResult: WorkerBriefResult = {
    ...baseResult,
    status: patched.status,
    model:
      accounting.model === null
        ? null
        : redactWorkerText(accounting.model, secrets),
    exit_code: ran.spawnFailed ? null : ran.code,
    latency_ms: latencyMs,
    wall_ms: Math.max(0, currentMs() - wallStart),
    touched_files: patched.touchedFiles,
    patch_path: patched.patchPath,
    usage: accounting.usage,
    tokens: accounting.tokens,
    cost_micros: accounting.costMicros,
    num_turns: claudeParsed?.numTurns ?? null,
    max_turns: input.maxTurns,
    hit_turn_cap: classified.hitTurnCap,
    cited_paths: citedPaths,
    error:
      patched.error === null ? null : redactWorkerText(patched.error, secrets),
    question:
      classified.question === null
        ? null
        : redactWorkerText(classified.question, secrets),
  };

  settleBriefAccounting({
    input,
    launchId,
    briefResult,
    accounting,
    reservation,
    spawnFailed: ran.spawnFailed,
  });

  return {
    result: briefResult,
    account,
    secrets,
    worktreeRemoved: true,
  };
}

interface BriefTeardownState {
  worktree: EphemeralWorktree | null;
  reservation: ActiveReservation | null;
  secrets: readonly string[];
  stopForwarder: (() => Promise<void>) | null;
}

function makeAbortedOutcome(
  baseResult: WorkerBriefResult,
  account: MachineAccount,
  outboxMd: string,
  wallStart: number,
  secrets: readonly string[] = [],
): BriefExecutionOutcome {
  const error = "worker interrupted by parent signal";
  writeOutboxMarkdown(outboxMd, `Worker timed out: ${error}`, secrets);
  return {
    result: {
      ...baseResult,
      status: "timeout",
      wall_ms: Math.max(0, currentMs() - wallStart),
      error,
    },
    account,
    secrets,
    worktreeRemoved: true,
  };
}

/** The directory the brief runs in: the target for `ro`, a fresh patch worktree for `patch` (registered in `state` for teardown). */
async function placeBriefCwd(
  input: BriefExecutionInput,
  state: BriefTeardownState,
  meta: { baseResult: WorkerBriefResult; outboxMd: string; wallStart: number },
): Promise<{ cwd: string } | { outcome: BriefExecutionOutcome }> {
  const { baseResult, outboxMd, wallStart } = meta;
  if (input.mode !== "patch") return { cwd: input.targetDir };
  if (input.abortSignal.aborted) {
    return {
      outcome: makeAbortedOutcome(
        baseResult,
        input.account,
        outboxMd,
        wallStart,
      ),
    };
  }
  const wtPath = join(input.runDir, "worktrees", input.briefId);
  const createWorktree = input.createWorktree ?? createPatchWorktree;
  const created = await createWorktree(input.repoRoot, input.targetDir, wtPath);
  if (!created.ok) {
    const cleaned = created.failure.code !== "worktree-cleanup-failed";
    if (!cleaned) input.activeWorktrees.add(wtPath);
    writeOutboxMarkdown(
      outboxMd,
      `Worker failed: ${created.failure.reason}`,
      [],
    );
    return {
      outcome: {
        result: {
          ...baseResult,
          status: "failed",
          wall_ms: Math.max(0, currentMs() - wallStart),
          error: created.failure.reason,
        },
        account: input.account,
        secrets: [],
        worktreeRemoved: cleaned,
      },
    };
  }
  state.worktree = created.value;
  input.activeWorktrees.add(created.value.path);
  return { cwd: created.value.cwd };
}

function prepareBriefLaunch(
  input: BriefExecutionInput,
  argv: string[],
  cwd: string,
) {
  const fn = input.prepareLaunch ?? prepareWorkerLaunch;
  return fn({
    account: input.account,
    machine: input.machine,
    mode: input.mode,
    tools: input.tools,
    argv,
    cwd,
    repoRoot: input.repoRoot,
    ...(input.dispatchRoot === undefined
      ? {}
      : { dispatchRoot: input.dispatchRoot }),
    briefConfigDir: join(input.runDir, "harness-config", input.briefId),
    ...(input.baseEnv === undefined ? {} : { baseEnv: input.baseEnv }),
  });
}

async function runBriefLifecycle(
  input: BriefExecutionInput,
  state: BriefTeardownState,
  meta: {
    wallStart: number;
    startedAtIso: string;
    launchId: string;
    outboxMd: string;
    configuredModel: string | null;
    baseResult: WorkerBriefResult;
  },
): Promise<BriefExecutionOutcome> {
  const {
    wallStart,
    startedAtIso,
    launchId,
    outboxMd,
    configuredModel,
    baseResult,
  } = meta;
  if (input.abortSignal.aborted) {
    return makeAbortedOutcome(baseResult, input.account, outboxMd, wallStart);
  }
  const spend = tryReserveWorkerSpend(
    input.account,
    launchId,
    input.role,
    input.repo,
    wallStart,
  );
  if (spend.refusedReason !== undefined) {
    return makeRefusedOutcome(
      baseResult,
      input.account,
      outboxMd,
      wallStart,
      "spend-cap-exceeded",
      spend.refusedReason,
    );
  }
  if (spend.reservation !== null) {
    state.reservation = spend.reservation;
    input.activeReservations.add(spend.reservation);
  }

  const placed = await placeBriefCwd(input, state, {
    baseResult,
    outboxMd,
    wallStart,
  });
  if ("outcome" in placed) return placed.outcome;
  const execCwd = placed.cwd;
  if (input.abortSignal.aborted) {
    return makeAbortedOutcome(baseResult, input.account, outboxMd, wallStart);
  }

  const command = buildHarnessCommand({
    vendor: input.account.vendor,
    mode: input.mode,
    tools: input.tools,
    model: configuredModel,
    effort: input.roleConfig.effort ?? null,
    maxTurns: input.maxTurns,
    title: `jig worker ${input.role} ${input.briefId}`,
    prompt: WORKER_PROMPT_TOKEN,
    baseEnv: input.baseEnv ?? process.env,
    withheld: withheldNames(input.machine),
  });
  const prepared = await prepareBriefLaunch(input, command.argv, execCwd);
  if (!prepared.ok) {
    if (input.abortSignal.aborted)
      return makeAbortedOutcome(baseResult, input.account, outboxMd, wallStart);
    const code: RefusalCode =
      prepared.failure.code === "launch-failed"
        ? "provider-held"
        : prepared.failure.code;
    return makeRefusedOutcome(
      baseResult,
      input.account,
      outboxMd,
      wallStart,
      code,
      prepared.failure.reason,
    );
  }

  state.secrets = prepared.value.secrets;
  state.stopForwarder = prepared.value.stop;

  if (input.abortSignal.aborted) {
    return makeAbortedOutcome(
      baseResult,
      input.account,
      outboxMd,
      wallStart,
      state.secrets,
    );
  }
  return spawnAndCollectBrief({
    input,
    prepared: prepared.value,
    execCwd,
    worktree: state.worktree,
    reservation: state.reservation,
    baseResult,
    configuredModel,
    launchId,
    outboxMd,
    wallStart,
    startedAtIso,
  });
}

export async function executeBrief(
  input: BriefExecutionInput,
): Promise<BriefExecutionOutcome> {
  const wallStart = currentMs();
  const outboxMd = join(input.outboxDir, `${input.briefId}.md`);
  const outboxJson = join(input.outboxDir, `${input.briefId}.json`);
  const configuredModel = resolvedModelFor(input.roleConfig, input.account);
  const baseResult = createBaseBriefResult(
    input,
    outboxMd,
    outboxJson,
    configuredModel,
  );
  const state: BriefTeardownState = {
    worktree: null,
    reservation: null,
    secrets: [],
    stopForwarder: null,
  };
  let worktreeRemoved = true;
  let outcome: BriefExecutionOutcome | undefined;

  try {
    outcome = await runBriefLifecycle(input, state, {
      wallStart,
      startedAtIso: isoFromMs(wallStart),
      launchId: `worker:${input.runId}:${input.briefId}`,
      outboxMd,
      configuredModel,
      baseResult,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeOutboxMarkdown(outboxMd, `Worker failed: ${message}`, state.secrets);
    outcome = {
      result: {
        ...baseResult,
        status: "failed",
        wall_ms: Math.max(0, currentMs() - wallStart),
        error: message,
      },
      account: input.account,
      secrets: state.secrets,
      worktreeRemoved: true,
    };
  } finally {
    if (state.reservation !== null) {
      settleOrReleaseReservation(state.reservation);
      input.activeReservations.delete(state.reservation);
    }
    if (state.stopForwarder !== null) {
      try {
        await state.stopForwarder();
      } catch (error) {
        swallow(error, "worker forwarder stop failed");
      }
    }
    if (state.worktree !== null) {
      worktreeRemoved = await input.removeWorktree(state.worktree.path);
    }
    input.lease.release();
  }

  return {
    ...(outcome ?? {
      result: {
        ...baseResult,
        wall_ms: Math.max(0, currentMs() - wallStart),
        error: "worker exited without producing a result",
      },
      account: input.account,
      secrets: state.secrets,
    }),
    worktreeRemoved: worktreeRemoved && (outcome?.worktreeRemoved ?? true),
  };
}
