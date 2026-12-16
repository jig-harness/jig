/**
 * Top-level orchestration for `jig worker run` and `jig worker check`:
 * pre-flight validation, TTL reaping, policy & admission checks, semaphore-
 * bounded parallel brief execution, parent signal teardown, clean-tree
 * verification, outbox/manifest writing, and telemetry recording.
 */
import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import {
  type MachineConfig,
  readMachineConfig,
} from "../dispatch/lib/machine-config.ts";
import { loadBriefProfiles } from "../dispatch/lib/worker-profiles.ts";
import { WORKERS_DEFAULTS } from "../dispatch/lib/workers-config.ts";
import { stateRoot as dispatchStateRoot } from "../dispatch/receipts.ts";
import { openSecretScope } from "../shared/credentials.ts";
import { failed, ok, type Outcome } from "../shared/outcome.ts";
import { currentMs, isoFromMs } from "../shared/time.ts";
import { redactWorkerText } from "./env.ts";
import { readContextFile } from "./context-file.ts";
import { parentSessionOf } from "./parent-session.ts";
import {
  type AdmittedRolePlan,
  evaluateRoleAdmission,
  resolveRepoContext,
} from "./policy.ts";
import {
  makeUnspawnedBriefResult,
  type PoolEntry,
  runBriefPool,
  type WorkerRunContext,
} from "./pool.ts";
import { KEEP_MARKER, reapExpiredRuns } from "./reaper.ts";
import { validateSessionRequest } from "./session-reuse.ts";
import { appendWorkerTelemetry, buildTelemetryRecord } from "./telemetry.ts";
import {
  buildWorkerPrompt,
  MAX_PROMPT_BYTES,
  promptProblem,
  resolveWorkerMode,
  resolveWorkerTools,
} from "./tools.ts";
import { snapshotTree } from "./tree.ts";
import {
  defaultModeForRole,
  type RefusalCode,
  WORKER_EXITS,
  type WorkerBriefResult,
  type WorkerCheckResult,
  type WorkerExitCode,
  type WorkerManifest,
  type WorkerMode,
  workerStateRoot,
} from "./types.ts";

const MAX_CLI_TIMEOUT_MS = 24 * 86_400_000;

export interface WorkerCheckOptions {
  role: string;
  dir?: string;
  json?: boolean;
  machineFile?: string;
  stateDir?: string;
  dispatchRoot?: string;
  nowMs?: number;
}

export interface WorkerRunOptions {
  role: string;
  mode?: WorkerMode;
  timeout?: string;
  dir?: string;
  tools?: string;
  contextFile?: string;
  sessionKey?: string;
  briefs: readonly string[];
  keep?: boolean;
  tag?: string;
  parentSession?: string;
  machineFile?: string;
  stateDir?: string;
  dispatchRoot?: string;
  baseEnv?: Record<string, string | undefined>;
}

/** Parse `--timeout <dur>` supporting `ms`, `s`, `m`, `h`, `d` up to 24d. */
function parseCliTimeout(value: string): Outcome<number, "usage"> {
  const match = /^(\d+)\s*(ms|s|m|h|d)$/.exec(value.trim());
  const units: Record<string, number> = {
    ms: 1,
    s: 1000,
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
  };
  const ms = match ? Number(match[1]) * (units[match[2] ?? ""] ?? 0) : 0;
  if (!match || !Number.isFinite(ms) || ms <= 0 || ms > MAX_CLI_TIMEOUT_MS)
    return failed(
      "usage",
      `--timeout must be a positive duration such as 500ms, 90s, 5m, 1h or 7d, at most 24d (got ${JSON.stringify(value)})`,
    );
  return ok(ms);
}

/** Generate a filesystem-safe, sortable run ID (`YYYYMMDDTHHMMSSZ-<8hex>`). */
function newWorkerRunId(nowMs = currentMs()): string {
  const stamp = isoFromMs(nowMs)
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  return `${stamp}-${randomBytes(4).toString("hex")}`;
}

/** Derive a deterministic, safe brief ID (`01-<slug>`), avoiding a duplicate 1-2 digit prefix. */
export function deriveBriefId(index: number, briefPath: string): string {
  const stem = basename(briefPath).replace(/\.[^.]*$/, "");
  const rawSlug = stem
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  const numberedStem = /^\d{1,2}[-_ ]+(?=.+)/.test(stem);
  const deduped = numberedStem
    ? rawSlug.replace(/^\d{1,2}-(?=[a-z0-9])/, "")
    : rawSlug;
  const slug = (deduped || rawSlug || "brief").slice(0, 40).replace(/-$/, "");
  return `${String(index + 1).padStart(2, "0")}-${slug || "brief"}`;
}

function validateBriefPaths(
  briefs: readonly string[],
  cwd: string,
): Outcome<string[], "usage"> {
  if (briefs.length === 0)
    return failed("usage", "at least one --brief <file> is required");
  const resolved: string[] = [];
  for (const raw of briefs) {
    const abs = resolve(cwd, raw);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(abs);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return failed("usage", `--brief cannot be read (${raw}): ${msg}`, error);
    }
    if (!st.isFile())
      return failed("usage", `--brief does not name a regular file: ${raw}`);
    resolved.push(abs);
  }
  return ok(resolved);
}

function refusedCheckResult(
  role: string,
  repo: string | null,
  code: RefusalCode,
  reason: string,
): WorkerCheckResult {
  return {
    available: false,
    role,
    default_mode: defaultModeForRole(role),
    account: null,
    provider: null,
    harness: null,
    model: null,
    effort: null,
    timeout_ms: null,
    max_concurrency: null,
    available_slots: 0,
    repo,
    reason_code: code,
    reason,
    candidates: [],
  };
}

function validateTargetDirectory(
  dirInput: string | undefined,
): Outcome<string, "usage"> {
  const dir = resolve(dirInput ?? process.cwd());
  if (!existsSync(dir)) return failed("usage", `--dir does not exist: ${dir}`);
  try {
    if (!statSync(dir).isDirectory())
      return failed("usage", `--dir is not a directory: ${dir}`);
  } catch (error) {
    return failed("usage", `--dir cannot be read: ${(error as Error).message}`);
  }
  return ok(dir);
}

interface WorkerSettings {
  machine: MachineConfig | null;
  profiles: ReadonlyMap<string, string>;
}

/** Snapshot each selected profile before any brief starts, including fallback accounts. */
function readWorkerSettings(
  options: WorkerCheckOptions,
): Outcome<WorkerSettings, "usage"> {
  const loaded = readMachineConfig(options.machineFile);
  if (!loaded.ok)
    return failed("usage", `invalid dispatch.yaml: ${loaded.failure.reason}`);
  const machine = loaded.value;
  if (machine?.localProblem !== undefined)
    return failed(
      "usage",
      `invalid dispatch.local.yaml: ${machine.localProblem}`,
    );

  const workers = machine?.workers;
  const role = workers?.roles[options.role];
  if (!machine || !workers || !role)
    return ok({ machine, profiles: new Map() });
  const selected = loadBriefProfiles(
    machine,
    role,
    options.role,
    workers.modelProfiles,
  );
  return selected.ok ? ok({ machine, profiles: selected.value }) : selected;
}

function unconfiguredRoleReason(
  role: string,
  machine: MachineConfig | null,
): string {
  return machine === null
    ? `worker role '${role}' is not configured (no dispatch.yaml found)`
    : `worker role '${role}' is not configured under workers.roles in ${machine.path}`;
}

/**
 * Execute `jig worker check`: read-only pre-flight probe without resolving
 * credentials, writing telemetry, or spawning any worker.
 */
export async function checkWorkerCommand(options: WorkerCheckOptions): Promise<{
  exitCode: WorkerExitCode;
  result?: WorkerCheckResult;
  usageError?: string;
}> {
  const dirCheck = validateTargetDirectory(options.dir);
  if (!dirCheck.ok)
    return {
      exitCode: WORKER_EXITS.USAGE,
      usageError: dirCheck.failure.reason,
    };
  const dir = dirCheck.value;

  const settings = readWorkerSettings(options);
  if (!settings.ok)
    return {
      exitCode: WORKER_EXITS.USAGE,
      usageError: settings.failure.reason,
    };
  const { machine } = settings.value;

  // Check role presence before git resolution so unconfigured hosts answer `role-not-configured`.
  if (machine === null || machine.workers?.roles[options.role] === undefined) {
    return {
      exitCode: WORKER_EXITS.REFUSED,
      result: refusedCheckResult(
        options.role,
        null,
        "role-not-configured",
        unconfiguredRoleReason(options.role, machine),
      ),
    };
  }

  const repoCtx = await resolveRepoContext(dir);
  if (!repoCtx.ok) {
    if (repoCtx.failure.code === "invalid-dir")
      return {
        exitCode: WORKER_EXITS.USAGE,
        usageError: repoCtx.failure.reason,
      };
    return {
      exitCode: WORKER_EXITS.REFUSED,
      result: refusedCheckResult(
        options.role,
        dir,
        "policy-unreadable",
        repoCtx.failure.reason,
      ),
    };
  }

  const admission = await evaluateRoleAdmission({
    role: options.role,
    machine,
    repoContext: repoCtx.value,
    readOnly: true,
    ...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
    ...(options.dispatchRoot === undefined
      ? {}
      : { dispatchRoot: options.dispatchRoot }),
    ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
  });
  return {
    exitCode: admission.ok ? WORKER_EXITS.OK : WORKER_EXITS.REFUSED,
    result: admission.ok ? admission.plan.check : admission.check,
  };
}

interface ValidatedRunInputs extends WorkerSettings {
  mode: WorkerMode;
  tools: string[] | null;
  cliTimeoutMs: number | undefined;
  briefPaths: string[];
  targetDir: string;
  /** The redacted `--context-file` text, or null. */
  context: string | null;
  sessionKey: string | null;
}

/** Check `--session-key` and `--context-file`. */
function validateRunExtras(
  options: WorkerRunOptions,
  briefCount: number,
): Outcome<{ context: string | null; sessionKey: string | null }, "usage"> {
  const keyed =
    options.sessionKey === undefined
      ? ok(null)
      : validateSessionRequest(options.sessionKey, briefCount);
  if (!keyed.ok) return keyed;
  const read =
    options.contextFile === undefined
      ? ok(null)
      : readContextFile(options.contextFile, process.cwd());
  if (!read.ok) return read;
  return ok({ context: read.value, sessionKey: keyed.value });
}

function validateRunInputs(
  options: WorkerRunOptions,
): Outcome<ValidatedRunInputs, "usage"> {
  const modeOutcome = resolveWorkerMode(options.role, options.mode);
  if (!modeOutcome.ok) return modeOutcome;
  const toolsOutcome = resolveWorkerTools(modeOutcome.value, options.tools);
  if (!toolsOutcome.ok) return toolsOutcome;

  let cliTimeoutMs: number | undefined;
  if (options.timeout !== undefined) {
    const parsed = parseCliTimeout(options.timeout);
    if (!parsed.ok) return parsed;
    cliTimeoutMs = parsed.value;
  }

  const briefsOutcome = validateBriefPaths(options.briefs, process.cwd());
  if (!briefsOutcome.ok) return briefsOutcome;
  if (modeOutcome.value === "inplace" && briefsOutcome.value.length > 1) {
    return failed(
      "usage",
      `--mode inplace accepts at most one --brief (received ${briefsOutcome.value.length})`,
    );
  }

  const extras = validateRunExtras(options, briefsOutcome.value.length);
  if (!extras.ok) return extras;

  const dirCheck = validateTargetDirectory(options.dir);
  if (!dirCheck.ok) return dirCheck;

  const settings = readWorkerSettings(options);
  if (!settings.ok) return settings;

  return ok({
    ...extras.value,
    mode: modeOutcome.value,
    tools: toolsOutcome.value,
    cliTimeoutMs,
    briefPaths: briefsOutcome.value,
    targetDir: dirCheck.value,
    ...settings.value,
  });
}

function redactOptional(
  value: string | null,
  secrets: readonly string[],
): string | null {
  return value === null ? null : redactWorkerText(value, secrets);
}

function redactBriefResult(
  brief: WorkerBriefResult,
  secrets: readonly string[],
): WorkerBriefResult {
  return {
    ...brief,
    model: redactOptional(brief.model, secrets),
    touched_files: brief.touched_files.map((p) => redactWorkerText(p, secrets)),
    cited_paths: brief.cited_paths.map((p) => redactWorkerText(p, secrets)),
    error: redactOptional(brief.error, secrets),
    question: redactOptional(brief.question, secrets),
  };
}

function redactManifest(
  manifest: WorkerManifest,
  secrets: readonly string[],
): { json: string; manifest: WorkerManifest } {
  const cleanManifest: WorkerManifest = {
    ...manifest,
    refusal:
      manifest.refusal === null
        ? null
        : {
            code: manifest.refusal.code,
            reason: redactWorkerText(manifest.refusal.reason, secrets),
          },
    briefs: manifest.briefs.map((brief) => redactBriefResult(brief, secrets)),
  };
  const json = redactWorkerText(
    `${JSON.stringify(cleanManifest, null, 2)}\n`,
    secrets,
  );
  return { json, manifest: cleanManifest };
}

/** The fields every manifest of a run opens with. */
function manifestHeader(
  ctx: WorkerRunContext,
  repo: string,
  finishedMs: number,
  runWallMs: number,
) {
  return {
    version: 1,
    run_id: ctx.runId,
    role: ctx.role,
    mode: ctx.mode,
    dir: ctx.targetDir,
    repo,
    state_dir: ctx.runDir,
    keep: ctx.keep,
    started_at: ctx.startedAt,
    finished_at: isoFromMs(finishedMs),
    wall_ms: runWallMs,
  } as const;
}

/** One result per brief of a run that never spawned a worker. */
function unspawnedBriefs(
  ctx: WorkerRunContext,
  params: {
    inboxPathOf: (id: string, index: number) => string;
    status: "refused" | "failed";
    wallMs: number;
    treeClean: boolean | null;
    error: string;
  },
): WorkerBriefResult[] {
  return ctx.briefIds.map((id, i) =>
    makeUnspawnedBriefResult({
      id,
      briefPath: ctx.briefPaths[i] ?? "",
      inboxPath: params.inboxPathOf(id, i),
      outboxDir: ctx.outboxDir,
      status: params.status,
      role: ctx.role,
      mode: ctx.mode,
      wallMs: params.wallMs,
      treeClean: params.treeClean,
      parentSession: ctx.parentSession,
      error: params.error,
      sessionKey: ctx.sessionKey,
    }),
  );
}

function buildRefusalManifest(
  ctx: WorkerRunContext,
  repo: string,
  code: RefusalCode,
  reason: string,
): WorkerManifest {
  const finishedMs = currentMs();
  const runWallMs = Math.max(0, finishedMs - ctx.runStartMs);
  const briefs = unspawnedBriefs(ctx, {
    inboxPathOf: (id) => join(ctx.inboxDir, `${id}.md`),
    status: "refused",
    wallMs: runWallMs,
    treeClean: null,
    error: reason,
  });
  for (const brief of briefs) {
    appendWorkerTelemetry(
      buildTelemetryRecord({
        runId: ctx.runId,
        repo,
        runWallMs,
        parentSession: ctx.parentSession,
        reworkTag: ctx.reworkTag,
        parallel: briefs.length,
        nowMs: finishedMs,
        brief,
        account: null,
      }),
      { stateDir: ctx.stateDir },
    );
  }
  return redactManifest(
    {
      ...manifestHeader(ctx, repo, finishedMs, runWallMs),
      exit_code: WORKER_EXITS.REFUSED,
      tree_clean: null,
      refusal: { code, reason },
      briefs,
    },
    [],
  ).manifest;
}

function writeSnapshotErrorManifest(
  ctx: WorkerRunContext,
  repo: string,
  inboxPaths: readonly string[],
  error: string,
): WorkerManifest {
  const finishedMs = currentMs();
  const runWallMs = Math.max(0, finishedMs - ctx.runStartMs);
  const briefs = unspawnedBriefs(ctx, {
    inboxPathOf: (_id, i) => inboxPaths[i] ?? "",
    status: "failed",
    wallMs: runWallMs,
    treeClean: false,
    error,
  });
  for (const brief of briefs) {
    writeFileSync(
      brief.outbox_md,
      redactWorkerText(`Worker failed: ${error}\n`, []),
      { mode: 0o600 },
    );
    writeFileSync(
      brief.outbox_json,
      redactWorkerText(`${JSON.stringify(brief, null, 2)}\n`, []),
      { mode: 0o600 },
    );
    appendWorkerTelemetry(
      buildTelemetryRecord({
        runId: ctx.runId,
        repo,
        runWallMs,
        parentSession: ctx.parentSession,
        reworkTag: ctx.reworkTag,
        parallel: briefs.length,
        nowMs: finishedMs,
        brief,
        account: null,
      }),
      { stateDir: ctx.stateDir },
    );
  }
  const { json, manifest } = redactManifest(
    {
      ...manifestHeader(ctx, repo, finishedMs, runWallMs),
      exit_code: WORKER_EXITS.FAILED,
      tree_clean: false,
      refusal: null,
      briefs,
    },
    [],
  );
  writeFileSync(join(ctx.runDir, "manifest.json"), json, { mode: 0o600 });
  return manifest;
}

function dirtyTreeReason(
  mode: WorkerMode,
  allWorktreesRemoved: boolean,
  snapshotError: string | undefined,
): string {
  if (snapshotError !== undefined)
    return `post-run clean-tree check failed: ${snapshotError}`;
  if (mode === "patch" && !allWorktreesRemoved)
    return "target working tree changed or ephemeral worktree could not be removed";
  if (mode === "patch")
    return "target working tree changed during isolated patch run";
  return "target working tree changed during read-only run";
}

function finalizeBriefEntry(params: {
  ctx: WorkerRunContext;
  repo: string;
  entry: PoolEntry;
  treeClean: boolean | null;
  treeCheckReason: string | undefined;
  allWorktreesRemoved: boolean;
  runWallMs: number;
  finishedMs: number;
  parallel: number;
}): WorkerBriefResult {
  const { ctx, entry, treeClean, allWorktreesRemoved, treeCheckReason } =
    params;
  const brief: WorkerBriefResult = {
    ...entry.brief,
    tree_clean: entry.brief.status === "refused" ? null : treeClean,
  };
  if (
    treeClean === false &&
    allWorktreesRemoved &&
    (brief.status === "ok" || brief.status === "blocked")
  ) {
    brief.status = "failed";
    const dirtyMsg = dirtyTreeReason(
      ctx.mode,
      allWorktreesRemoved,
      treeCheckReason,
    );
    brief.error = brief.error ? `${dirtyMsg}; ${brief.error}` : dirtyMsg;
  }
  const safeBrief = redactBriefResult(brief, entry.secrets);
  writeFileSync(
    safeBrief.outbox_json,
    redactWorkerText(`${JSON.stringify(safeBrief, null, 2)}\n`, entry.secrets),
    { mode: 0o600 },
  );
  appendWorkerTelemetry(
    buildTelemetryRecord({
      runId: ctx.runId,
      repo: params.repo,
      runWallMs: params.runWallMs,
      parentSession: ctx.parentSession,
      reworkTag: ctx.reworkTag,
      parallel: params.parallel,
      nowMs: params.finishedMs,
      brief: safeBrief,
      account: entry.account,
    }),
    { stateDir: ctx.stateDir, secrets: entry.secrets },
  );
  return safeBrief;
}

function computeRunExitCode(
  finalBriefs: readonly WorkerBriefResult[],
  treeClean: boolean | null,
): { exitCode: WorkerExitCode; allRefused: boolean } {
  const allRefused =
    finalBriefs.length > 0 &&
    finalBriefs.every((brief) => brief.status === "refused");
  if (allRefused && treeClean !== false)
    return { exitCode: WORKER_EXITS.REFUSED, allRefused: true };
  const anyBad =
    treeClean === false ||
    finalBriefs.some(
      (brief) =>
        brief.status === "failed" ||
        brief.status === "timeout" ||
        brief.status === "refused",
    );
  if (anyBad) return { exitCode: WORKER_EXITS.FAILED, allRefused: false };
  const anyBlocked = finalBriefs.some((brief) => brief.status === "blocked");
  return {
    exitCode: anyBlocked ? WORKER_EXITS.BLOCKED : WORKER_EXITS.OK,
    allRefused: false,
  };
}

type RunCommandResult = {
  exitCode: WorkerExitCode;
  manifest?: WorkerManifest;
  manifestJson?: string;
  usageError?: string;
};

async function admitWorkerRun(
  ctx: WorkerRunContext,
  machine: ValidatedRunInputs["machine"],
): Promise<
  | {
      ok: true;
      plan: AdmittedRolePlan;
      machine: NonNullable<ValidatedRunInputs["machine"]>;
    }
  | { ok: false; response: RunCommandResult }
> {
  if (machine === null || machine.workers?.roles[ctx.role] === undefined) {
    return {
      ok: false,
      response: {
        exitCode: WORKER_EXITS.REFUSED,
        manifest: buildRefusalManifest(
          ctx,
          ctx.targetDir,
          "role-not-configured",
          unconfiguredRoleReason(ctx.role, machine),
        ),
      },
    };
  }
  const repoCtx = await resolveRepoContext(ctx.targetDir);
  if (!repoCtx.ok) {
    if (repoCtx.failure.code === "invalid-dir")
      return {
        ok: false,
        response: {
          exitCode: WORKER_EXITS.USAGE,
          usageError: repoCtx.failure.reason,
        },
      };
    return {
      ok: false,
      response: {
        exitCode: WORKER_EXITS.REFUSED,
        manifest: buildRefusalManifest(
          ctx,
          ctx.targetDir,
          "policy-unreadable",
          repoCtx.failure.reason,
        ),
      },
    };
  }
  const admission = await evaluateRoleAdmission({
    role: ctx.role,
    machine,
    repoContext: repoCtx.value,
    stateDir: ctx.stateDir,
    dispatchRoot: ctx.dispatchRoot,
    nowMs: ctx.runStartMs,
  });
  if (!admission.ok) {
    return {
      ok: false,
      response: {
        exitCode: WORKER_EXITS.REFUSED,
        manifest: buildRefusalManifest(
          ctx,
          repoCtx.value.repo,
          admission.code,
          admission.reason,
        ),
      },
    };
  }
  return { ok: true, plan: admission.plan, machine };
}

async function verifyTreeCleanAfterRun(
  mode: WorkerMode,
  repoRoot: string,
  beforeFingerprint: string | null,
  allWorktreesRemoved: boolean,
): Promise<{ clean: boolean | null; reason?: string }> {
  if (mode === "inplace") return { clean: null };
  const after = await snapshotTree(repoRoot);
  if (!after.ok) return { clean: false, reason: after.failure.reason };
  const parentClean =
    beforeFingerprint !== null && after.value === beforeFingerprint;
  return {
    clean: mode === "patch" ? parentClean && allWorktreesRemoved : parentClean,
  };
}

function finalizeRunManifest(params: {
  ctx: WorkerRunContext;
  repo: string;
  entries: ReadonlyArray<PoolEntry | undefined>;
  treeClean: boolean | null;
  treeCheckReason: string | undefined;
  allWorktreesRemoved: boolean;
}): RunCommandResult {
  const {
    ctx,
    repo,
    entries,
    treeClean,
    treeCheckReason,
    allWorktreesRemoved,
  } = params;
  const finishedMs = currentMs();
  const runWallMs = Math.max(0, finishedMs - ctx.runStartMs);
  const presentEntries = entries.filter(
    (entry): entry is PoolEntry => entry !== undefined,
  );
  const finalBriefs = presentEntries.map((entry) =>
    finalizeBriefEntry({
      ctx,
      repo,
      entry,
      treeClean,
      treeCheckReason,
      allWorktreesRemoved,
      runWallMs,
      finishedMs,
      parallel: entries.length,
    }),
  );

  const { exitCode, allRefused } = computeRunExitCode(finalBriefs, treeClean);
  const firstRefusal = presentEntries.find(
    (entry) => entry.preSpawnRefusal !== undefined,
  )?.preSpawnRefusal;
  const allSecrets = presentEntries.flatMap((entry) => entry.secrets);
  const { json, manifest } = redactManifest(
    {
      ...manifestHeader(ctx, repo, finishedMs, runWallMs),
      exit_code: exitCode,
      tree_clean: treeClean,
      refusal: allRefused && firstRefusal ? firstRefusal : null,
      briefs: finalBriefs,
    },
    allSecrets,
  );
  writeFileSync(join(ctx.runDir, "manifest.json"), json, { mode: 0o600 });
  return { exitCode, manifest, manifestJson: json };
}

/**
 * Why a brief rendered with the longest selected profile cannot be one process
 * argument, or null. Rendering each brief before any of them starts keeps an
 * over-limit prompt a usage error rather than a failed launch. No account is
 * chosen yet, so whether a read-only worker gets a shell is unknown: both
 * wordings are rendered and each must fit.
 */
function promptBudgetProblem(params: {
  briefs: ReadonlyArray<{ path: string; text: string }>;
  profiles: ReadonlyMap<string, string>;
  mode: WorkerMode;
  tools: readonly string[] | null;
  timeoutMs: number;
  context: string | null;
}): string | null {
  let profile: string | undefined;
  for (const guidance of params.profiles.values())
    if (profile === undefined || guidance.length > profile.length)
      profile = guidance;
  const startedMs = currentMs();
  for (const brief of params.briefs) {
    for (const readOnlyShell of [false, true]) {
      const prompt = buildWorkerPrompt({
        mode: params.mode,
        tools: params.tools,
        readOnlyShell,
        timeoutMs: params.timeoutMs,
        startedMs,
        briefText: brief.text,
        context: params.context,
        ...(profile === undefined ? {} : { profile }),
      });
      const bytes = Buffer.byteLength(prompt);
      // Exact-secret masking can replace any eight-byte run with the
      // ten-byte marker. Budget its worst possible expansion before launch.
      const problem =
        promptProblem(prompt) ??
        (bytes + Math.floor(bytes / 8) * 2 > MAX_PROMPT_BYTES
          ? `the rendered prompt can grow beyond ${MAX_PROMPT_BYTES} bytes after secret redaction`
          : null);
      if (problem !== null) return `--brief ${brief.path}: ${problem}`;
    }
  }
  return null;
}

/**
 * Execute `jig worker run`: validate CLI flags, check default-branch policy
 * and account admission, stage inbox/outbox outside the repo, execute briefs
 * with bounded concurrency and process-group teardown, verify `tree_clean`,
 * write manifest + telemetry, and return deterministic exit code `0|1|2|3|4`.
 */
export async function runWorkerCommand(
  options: WorkerRunOptions,
): Promise<RunCommandResult> {
  const runStartMs = currentMs();
  const baseEnv = options.baseEnv ?? process.env;
  const stateDir = options.stateDir ?? workerStateRoot();
  const dispatchRoot = options.dispatchRoot ?? dispatchStateRoot();

  const validated = validateRunInputs(options);
  if (!validated.ok)
    return {
      exitCode: WORKER_EXITS.USAGE,
      usageError: validated.failure.reason,
    };
  const {
    mode,
    tools,
    cliTimeoutMs,
    briefPaths,
    targetDir,
    machine,
    context,
    sessionKey,
  } = validated.value;

  const ttlMs = machine?.workers?.ttlMs ?? WORKERS_DEFAULTS.ttlMs;
  reapExpiredRuns(ttlMs, { stateDir, nowMs: runStartMs });

  const runId = newWorkerRunId(runStartMs);
  const closeSecretScope = openSecretScope(`worker:${runId}`);
  try {
    const runDir = join(stateDir, runId);
    const ctx: WorkerRunContext = {
      runId,
      runDir,
      inboxDir: join(runDir, "inbox"),
      outboxDir: join(runDir, "outbox"),
      stateDir,
      dispatchRoot,
      runStartMs,
      startedAt: isoFromMs(runStartMs),
      role: options.role,
      mode,
      targetDir,
      keep: options.keep === true,
      parentSession: parentSessionOf(baseEnv, options.parentSession),
      reworkTag: options.tag ?? null,
      briefIds: briefPaths.map((path, index) => deriveBriefId(index, path)),
      briefPaths,
      context,
      sessionKey,
    };

    const admitted = await admitWorkerRun(ctx, machine);
    if (!admitted.ok) return admitted.response;

    const { plan } = admitted;
    const { repoRoot, repo } = plan.repoContext;
    const briefs = briefPaths.map((src) => ({
      path: src,
      text: readFileSync(src, "utf8"),
    }));
    const overBudget = promptBudgetProblem({
      briefs,
      profiles: validated.value.profiles,
      mode,
      tools,
      timeoutMs: cliTimeoutMs ?? plan.timeoutMs,
      context,
    });
    if (overBudget !== null)
      return { exitCode: WORKER_EXITS.USAGE, usageError: overBudget };
    mkdirSync(ctx.inboxDir, { recursive: true, mode: 0o700 });
    mkdirSync(ctx.outboxDir, { recursive: true, mode: 0o700 });
    if (ctx.keep) writeFileSync(join(runDir, KEEP_MARKER), "", { mode: 0o600 });
    const inboxPaths = ctx.briefIds.map((id, i) => {
      const dest = join(ctx.inboxDir, `${id}.md`);
      copyFileSync(briefPaths[i] as string, dest);
      return dest;
    });
    const briefTexts = briefs.map((brief) => brief.text);

    let beforeFingerprint: string | null = null;
    if (mode !== "inplace") {
      const snap = await snapshotTree(repoRoot);
      if (!snap.ok) {
        return {
          exitCode: WORKER_EXITS.FAILED,
          manifest: writeSnapshotErrorManifest(
            ctx,
            repo,
            inboxPaths,
            snap.failure.reason,
          ),
        };
      }
      beforeFingerprint = snap.value;
    }

    const { entries, allWorktreesRemoved } = await runBriefPool({
      ctx,
      plan,
      machineConfig: admitted.machine,
      profiles: validated.value.profiles,
      tools,
      effectiveTimeoutMs: cliTimeoutMs ?? plan.timeoutMs,
      inboxPaths,
      briefTexts,
      baseEnv,
    });

    const treeCheck = await verifyTreeCleanAfterRun(
      mode,
      repoRoot,
      beforeFingerprint,
      allWorktreesRemoved,
    );
    return finalizeRunManifest({
      ctx,
      repo,
      entries,
      treeClean: treeCheck.clean,
      treeCheckReason: treeCheck.reason,
      allWorktreesRemoved,
    });
  } finally {
    closeSecretScope();
  }
}
