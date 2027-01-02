/**
 * What the driver hands each pass about its round, and records as a pass
 * starts. Every pass, review or repair, reads its round in `DRIVE_PR_ROUND`
 * and stamps its round report with it (`round-report.ts`); the driver
 * remembers the round and start time of the last pass it started, the only
 * round report its closing report reads, and only when the pass wrote it (`closing-report.ts`). A
 * documented pass's prompt also states the deadline of its spawn
 * (`withPassDeadline`), after the wall-clock cap's cut.
 *
 * A pass is prepared (`prepareRoundPass`) and spawned (`runRoundPass`) in
 * two steps on purpose: the preparation installs the pass-guard shims,
 * which probe git synchronously, so it runs before the caller's final
 * mailbox/claim checkpoint — the probes must not sit between that
 * checkpoint and the spawn, where a directive or takeover landing during
 * them would be missed.
 */
import { StringDecoder } from "node:string_decoder";
import {
  CODEX_NAME,
  CODEX_PROFILE_BASE_URL_ENV,
  withCodexProfileBaseUrl,
} from "../../../../../../../plugin/shared/agent-harness/codex.ts";
import {
  type AgentHarness,
  harnessOfProgram,
  type PermissionRequestScanner,
} from "../../../../../../../plugin/shared/agent-harness/index.ts";
import { guardClaudePass } from "../../../../shared/drive-pass-hook.ts";
import {
  type InstalledPassGuardShims,
  installPassGuardShims,
} from "../../../../shared/drive-pass-shim.ts";
import { CLAUDE_CODE_RUNTIME } from "../../../../../../../plugin/shared/agent-harness/port.ts";
import { fail } from "../../../../../../../plugin/shared/drive/cli.ts";
import { swallow } from "../../../../../../../plugin/shared/errors.ts";
import { currentIso } from "../../../../../../../plugin/shared/time.ts";
import { runObservedPass } from "../driver-observation.ts";
import { withPassDeadline } from "../pass-command.ts";
import type {
  RunOptions,
  RunResult,
} from "../../../../../../../plugin/shared/drive/proc.ts";
import { guardRunningPass } from "./held-pass-tasks.ts";
import { readDriveState } from "./rearm.ts";
import { driverRuntime } from "./runtime.ts";
import { noteTakeover } from "./lifecycle.ts";
import type { DriveLock } from "./locks.ts";
import { type PendingPass, passStartLowerBound } from "./pass-processes.ts";
import {
  forgetPendingPass,
  lostLock,
  rememberPendingPass,
  RUNNING,
} from "./pending-pass-record.ts";
import { SINGLE_INSTANCE_LOCK_EXIT } from "./settings.ts";
import { observeProviderWall } from "./pass-provider-wall.ts";
import { observeProviderTransport } from "./pass-provider-transport.ts";
import { PROVIDER_IDENTITY, PROVIDER_IDENTITY_VARIABLE } from "../identity.ts";
import type { ProviderTransportReset } from "../../../../shared/outbound/provider-transport.ts";
import type { QuotaBlock } from "../quota/types.ts";

/** The variable a pass reads its round from. */
export const ROUND_VARIABLE = "DRIVE_PR_ROUND";

/** `env` for a pass of round `round`. */
export function withPassRound(
  env: NodeJS.ProcessEnv,
  round: number,
): NodeJS.ProcessEnv {
  env[ROUND_VARIABLE] = String(round);
  return env;
}

/**
 * The round a repair pass runs in: the round of the last pass this driver
 * started, else the drive's durable round count, else `0`.
 */
export async function repairRound(pr: string): Promise<number> {
  if (driverRuntime.passRound !== null) return driverRuntime.passRound;
  const state = await readDriveState(pr).catch((error: unknown) => {
    swallow(error, "the drive state could not be read for a repair's round");
    return null;
  });
  return state?.rounds ?? 0;
}

// Read a bounded amount of each stream and keep only the classified tool name.
function permissionObserver(make: () => PermissionRequestScanner) {
  const decoders = {
    stdout: new StringDecoder("utf8"),
    stderr: new StringDecoder("utf8"),
  };
  const scans = { stdout: make(), stderr: make() };
  let tool: string | null = null;
  const drain = (stream: keyof typeof scans, text: string) => {
    if (text === "") return;
    scans[stream].write(text);
    const found = scans[stream].request();
    if (found !== null) tool = found;
  };
  return {
    observe(stream: keyof typeof scans, bytes: Buffer) {
      if (tool === null) drain(stream, decoders[stream].write(bytes));
    },
    finish() {
      if (tool === null)
        for (const stream of ["stdout", "stderr"] as const)
          drain(stream, decoders[stream].end());
      return tool;
    },
  };
}

export interface RoundPassResult extends RunResult {
  providerWall: QuotaBlock | null;
  /** A confirmed transient provider transport reset the failed pass reported, if any. */
  providerTransportReset: ProviderTransportReset | null;
  permissionRequest: string | null;
}

function observePassOutput(harness: AgentHarness | null, options: RunOptions) {
  const identity = (options.env ?? process.env)[PROVIDER_IDENTITY_VARIABLE];
  const wall =
    harness !== null && PROVIDER_IDENTITY.test(identity ?? "")
      ? observeProviderWall(harness.name)
      : null;
  const transport = observeProviderTransport(harness?.name);
  const permissionScan = harness?.permissionRequestScan;
  const permission =
    permissionScan === undefined
      ? null
      : permissionObserver(() => permissionScan());
  const onInheritedOutput: RunOptions["onInheritedOutput"] = (
    stream,
    bytes,
  ) => {
    wall?.observe(stream, bytes);
    transport.observe(stream, bytes);
    permission?.observe(stream, bytes);
    options.onInheritedOutput?.(stream, bytes);
  };
  return {
    options: { onInheritedOutput },
    finish(result: RunResult): RoundPassResult {
      const request = permission?.finish() ?? null;
      const passEnded = !result.timedOut && !result.spawnFailed;
      const reset = transport.finish(result.code === 0);
      return {
        ...result,
        providerWall: passEnded
          ? (wall?.finish(result.code === 0) ?? null)
          : null,
        providerTransportReset: passEnded ? reset : null,
        permissionRequest: passEnded && result.code !== 0 ? request : null,
      };
    },
  };
}

/** The result of a pass nothing was spawned for. */
function notStarted(stderr: string): RoundPassResult {
  return {
    code: 2,
    stdout: "",
    stderr,
    stderrTail: "",
    timedOut: false,
    spawnFailed: true,
    bufferExceeded: false,
    providerWall: null,
    providerTransportReset: null,
    permissionRequest: null,
  };
}

/**
 * Refuse a pass before its spawn. The reason goes to stderr here, matching
 * `preparePassSpawn`, so callers that stop before spawning still surface why
 * the pass could not start.
 */
function refusePass(reason: string): { ok: false; result: RoundPassResult } {
  const message = `drive pass guard: refusing to spawn the pass — ${reason}`;
  console.error(message);
  return { ok: false, result: notStarted(`${message}\n`) };
}

function preparePassSpawn(
  argv: string[],
  harness: AgentHarness | null,
  options: RunOptions,
):
  | {
      ok: true;
      argv: string[];
      env: Record<string, string | undefined> | undefined;
    }
  | { ok: false; result: RoundPassResult } {
  const baseEnv = options.env ?? process.env;
  const profileBaseUrl = baseEnv[CODEX_PROFILE_BASE_URL_ENV];
  let env: Record<string, string | undefined> | undefined =
    harness?.environment.headlessVariables === undefined
      ? options.env
      : { ...baseEnv, ...harness.environment.headlessVariables(baseEnv) };
  if (typeof profileBaseUrl !== "string" || profileBaseUrl === "")
    return { ok: true, argv, env };
  if (harness?.name !== CODEX_NAME) {
    console.error(
      `drive.ts: ${CODEX_PROFILE_BASE_URL_ENV} requires a Codex pass command`,
    );
    return {
      ok: false,
      result: notStarted(""),
    };
  }
  env = { ...(env ?? baseEnv) };
  delete env[CODEX_PROFILE_BASE_URL_ENV];
  return { ok: true, argv: withCodexProfileBaseUrl(argv, profileBaseUrl), env };
}

/** A pass fully prepared for its spawn, or why nothing may be spawned. */
export type PreparedRoundPass =
  | {
      ok: true;
      /** The harness-adjusted argv; the deadline is applied at spawn. */
      argv: string[];
      harness: AgentHarness | null;
      /** The installed pass-guard shims: the env the pass spawns with. */
      installed: Extract<InstalledPassGuardShims, { ok: true }>;
    }
  | { ok: false; result: RoundPassResult };

/**
 * Prepare a pass for spawning: harness-adjusted argv and the pass-guard
 * shims, installed with the pass's final environment, and for Claude Code one
 * run of its turn-budget guard (`drive-pass-hook.ts`). Callers run this
 * BEFORE their final mailbox/claim checkpoint, not between it and the
 * spawn: installing the shims probes git synchronously (rev-parse, remotes
 * and one `remote get-url` per remote, each bounded to five seconds), and
 * while a probe blocks the event loop can process no heartbeat, takeover
 * notification or directive — a claim revoked or a directive posted during
 * the install would otherwise be missed, and the pass would still spawn.
 * Prepared first, the caller's checkpoint stays the last await before the
 * spawn, exactly as its own comment promises. A refused preparation returns
 * `ok: false` for `runRoundPass` to report; nothing is spawned either way.
 */
export function prepareRoundPass(
  argv: string[],
  options: RunOptions,
): PreparedRoundPass {
  const harness = harnessOfProgram(argv[0] ?? "");
  const prepared = preparePassSpawn(argv, harness, options);
  if (!prepared.ok) return { ok: false, result: prepared.result };
  const installed = installPassGuardShims(
    prepared.env ?? options.env ?? process.env,
    options.cwd ?? process.cwd(),
  );
  // Fail closed: a guarded POSIX pass whose process-boundary shims cannot
  // be installed, or whose turn-budget guard does not answer, is never
  // spawned with the guard silently disarmed.
  if (!installed.ok) return refusePass(installed.reason);
  if (harness?.runtime !== CLAUDE_CODE_RUNTIME || installed.shimDir === null)
    return { ok: true, argv: prepared.argv, harness, installed };
  const guarded = guardClaudePass(prepared.argv, {
    env: installed.env,
    cwd: options.cwd ?? process.cwd(),
    directory: installed.shimDir,
  });
  if (!guarded.ok) {
    installed.cleanup();
    return refusePass(guarded.failure.reason);
  }
  return { ok: true, argv: guarded.value, harness, installed };
}

/**
 * Remove the shims `prepareRoundPass` installed, whatever the preparation's
 * outcome: a dispatch that never reached `runRoundPass`'s own cleanup —
 * a mailbox stop, a refused charge, a spent wall-clock cap — still owes the
 * temporary directory its removal, and `runRoundPass`'s cleanup stays
 * idempotent beside it.
 */
export function cleanupPreparedPass(prepared: PreparedRoundPass): void {
  if (prepared.ok) prepared.installed.cleanup();
}

/** Record the pass as far as its spawn has filled it in; a caller that holds no lock records none. */
function recordPass(held: readonly DriveLock[], pending?: PendingPass) {
  if (pending === undefined || held.length === 0) return "recorded";
  const start = pending.start ?? passStartLowerBound();
  const wrote = rememberPendingPass(held, { ...pending, start }, RUNNING);
  // Noted here, not by a renewal: the database may take no write any more.
  if (wrote === "lost") noteTakeover(lostLock(held) ?? { what: "drive" });
  return wrote;
}

/** Stamp a pass's round at spawn. */
export async function runRoundPass(
  prepared: PreparedRoundPass,
  {
    round,
    pending,
    held = [],
  }: { round: number; pending?: PendingPass; held?: readonly DriveLock[] },
  options: RunOptions,
): Promise<RoundPassResult> {
  if (!prepared.ok) return prepared.result;
  let startedAt: string | null = null;
  const output = observePassOutput(prepared.harness, options);
  // The prompt states the deadline this spawn runs under, after the cap's cut.
  const passArgv = withPassDeadline(prepared.argv, options.timeoutSec);
  const wrote = recordPass(held, pending);
  if (wrote !== "recorded")
    fail(
      wrote === "lost" ? SINGLE_INSTANCE_LOCK_EXIT : 1,
      `drive.ts: not starting the pass: ${wrote === "lost" ? "another driver recovered a drive lock" : "it could not be recorded against this drive's locks. Make the drive database writable, then re-arm"}.`,
    );
  let result: RunResult;
  try {
    result = await runObservedPass(passArgv, {
      ...options,
      env: prepared.installed.env,
      stdout: "inherit",
      stderr: "inherit",
      detached: true,
      ...output.options,
      onSpawn: (handle) => {
        driverRuntime.incompletePasses += 1;
        startedAt = currentIso();
        const guarded = guardRunningPass(handle, pending);
        driverRuntime.activePass = guarded;
        driverRuntime.passRound = round;
        driverRuntime.passStartedAt = startedAt;
        driverRuntime.quotaScanTruncated = [];
        options.onSpawn?.(handle);
        if (recordPass(held, pending) === "recorded") return;
        console.error("drive.ts: cannot record the started pass; stopping it.");
        // After a takeover the dispatch waits for this witness before it
        // gives up the lock that is left.
        driverRuntime.passStopWitness = guarded.stop();
      },
    });
  } finally {
    if (startedAt === null) forgetPendingPass(held);
    prepared.installed.cleanup();
  }
  if (
    startedAt !== null &&
    result.code === 0 &&
    !result.timedOut &&
    !result.bufferExceeded &&
    !driverRuntime.driverShuttingDown &&
    driverRuntime.compromised === ""
  )
    driverRuntime.incompletePasses -= 1;
  return output.finish(result);
}
