/**
 * What the driver hands each pass about its round, and records as a pass
 * starts. Every pass, review or repair, reads its round in `DRIVE_PR_ROUND`
 * and stamps its round report with it (`round-report.ts`); the driver
 * remembers the round and start time of the last pass it started, the only
 * round report its closing report reads, and only when the pass wrote it (`closing-report.ts`). A
 * documented pass's prompt also states the deadline of its spawn
 * (`withPassDeadline`), after the wall-clock cap's cut. Under the
 * dispatcher's wrapper (`shared/driver-report.ts`), the driver records each
 * known session id on the launch record, round by round.
 *
 * A pass is prepared (`prepareRoundPass`) and spawned (`runRoundPass`) in
 * two steps on purpose: the preparation installs the pass-guard shims,
 * which probe git synchronously, so it runs before the caller's final
 * mailbox/claim checkpoint — the probes must not sit between that
 * checkpoint and the spawn, where a directive or takeover landing during
 * them would be missed.
 */
import { StringDecoder } from "node:string_decoder";
import { recordRoundSession } from "../../../../../dispatch/lib/round-sessions.ts";
import {
  CODEX_NAME,
  CODEX_PROFILE_BASE_URL_ENV,
  withCodexProfileBaseUrl,
} from "../../../../../shared/agent-harness/codex.ts";
import {
  type AgentHarness,
  harnessOfProgram,
  type PermissionRequestScanner,
} from "../../../../../shared/agent-harness/index.ts";
import { driverReportPath } from "../../../../../shared/driver-report.ts";
import {
  type InstalledPassGuardShims,
  installPassGuardShims,
} from "../../../../../shared/drive-pass-shim.ts";
import { swallow } from "../../../../../shared/errors.ts";
import { launchOf } from "../../../../../shared/launched-session.ts";
import { currentIso } from "../../../../../shared/time.ts";
import { runObservedPass } from "../driver-observation.ts";
import { withPassDeadline } from "../pass-command.ts";
import type {
  RunOptions,
  RunResult,
} from "../../../../../shared/drive/proc.ts";
import { readDriveState } from "./rearm.ts";
import { driverRuntime } from "./runtime.ts";
import { observeProviderWall } from "./pass-provider-wall.ts";
import { observeProviderTransport } from "./pass-provider-transport.ts";
import { PROVIDER_IDENTITY, PROVIDER_IDENTITY_VARIABLE } from "../identity.ts";
import type { ProviderTransportReset } from "../../../../../shared/outbound/provider-transport.ts";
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

/** A failed launch-record write is logged without interrupting the pass. */
function recordSession(
  launch: string,
  pr: string,
  round: number,
  session: string,
  startedAt: string,
): void {
  try {
    const refused = recordRoundSession(
      launch,
      Number(pr),
      round,
      session,
      undefined,
      startedAt,
    );
    if (refused !== null)
      console.error(
        `drive.ts: round ${round}'s pass session was not recorded on launch record ${launch}: ${refused}`,
      );
  } catch (error) {
    swallow(error, "a pass session could not be saved on its launch record");
    console.error(
      `drive.ts: round ${round}'s pass session was not recorded on launch record ${launch} (${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

/** A harness that prints its session id (Codex) writes it in its startup header. Inspect a bounded prefix of each stream. */
const STARTUP_BYTES = 16 * 1024;

function printedSession(harness: AgentHarness, keep: (id: string) => void) {
  const prefix = { stdout: "", stderr: "" };
  const remaining = { stdout: STARTUP_BYTES, stderr: STARTUP_BYTES };
  let found = false;
  const inspect = (text: string) => {
    if (found) return;
    const session = harness.sessionIdIn(text);
    if (session === null) return;
    found = true;
    keep(session);
  };
  return {
    observe(stream: "stdout" | "stderr", bytes: Buffer) {
      if (found || remaining[stream] === 0) return;
      const chunk = bytes.subarray(0, remaining[stream]);
      remaining[stream] -= chunk.length;
      const text = prefix[stream] + chunk.toString("utf8");
      const lineEnd = text.lastIndexOf("\n") + 1;
      prefix[stream] = text.slice(lineEnd);
      inspect(text.slice(0, lineEnd));
    },
    finish() {
      // An unterminated line can only be accepted after the output ends.
      for (const stream of ["stdout", "stderr"] as const) {
        if (remaining[stream] > 0) inspect(prefix[stream]);
      }
    },
  };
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

function observePassOutput(
  harness: AgentHarness | null,
  options: RunOptions,
  keep: ((id: string) => void) | null,
) {
  const startup =
    keep !== null && harness?.capabilities.sessionId === "printed"
      ? printedSession(harness, keep)
      : null;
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
    startup?.observe(stream, bytes);
    wall?.observe(stream, bytes);
    transport.observe(stream, bytes);
    permission?.observe(stream, bytes);
    options.onInheritedOutput?.(stream, bytes);
  };
  return {
    options: { onInheritedOutput },
    finish(result: RunResult): RoundPassResult {
      startup?.finish();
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
      result: {
        code: 2,
        stdout: "",
        stderr: "",
        stderrTail: "",
        timedOut: false,
        spawnFailed: true,
        bufferExceeded: false,
        providerWall: null,
        providerTransportReset: null,
        permissionRequest: null,
      },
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
 * shims, installed with the pass's final environment. Callers run this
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
  if (!installed.ok) {
    // Fail closed: a guarded POSIX pass whose process-boundary shims cannot
    // be installed is never spawned with the guard silently disarmed — no
    // signal says whether the pass's runtime armed a pre-tool hook.
    return {
      ok: false,
      result: {
        code: 2,
        stdout: "",
        stderr: `drive pass guard: refusing to spawn the pass — ${installed.reason}\n`,
        stderrTail: "",
        timedOut: false,
        spawnFailed: true,
        bufferExceeded: false,
        providerWall: null,
        providerTransportReset: null,
        permissionRequest: null,
      },
    };
  }
  return { ok: true, argv: prepared.argv, harness, installed };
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

/** Stamp a pass's round at spawn and record its id as soon as it is known. */
export async function runRoundPass(
  prepared: PreparedRoundPass,
  { pr, round, session }: { pr: string; round: number; session: string | null },
  options: RunOptions,
): Promise<RoundPassResult> {
  if (!prepared.ok) return prepared.result;
  const launch = driverReportPath() === null ? null : launchOf(process.env);
  let startedAt: string | null = null;
  const keep = (id: string) => {
    if (launch !== null && startedAt !== null)
      recordSession(launch, pr, round, id, startedAt);
  };
  const output = observePassOutput(
    prepared.harness,
    options,
    launch === null ? null : keep,
  );
  // The prompt states the deadline this spawn runs under, after the cap's cut.
  const passArgv = withPassDeadline(prepared.argv, options.timeoutSec);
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
        driverRuntime.activePass = handle;
        driverRuntime.passRound = round;
        driverRuntime.passStartedAt = startedAt;
        driverRuntime.quotaScanTruncated = [];
        if (session !== null) keep(session);
        options.onSpawn?.(handle);
      },
    });
  } finally {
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
