// Scope: `jig limits <tool>`: what the dispatcher asks before it claims work
// for a runner, so that no attempt is spent on an account that cannot answer.
// One JSON line, exit 0 whatever the state; it starts no agent.
import { agentEnv } from "./agent-env.ts";
import {
  ANTIGRAVITY_PROFILE_ENV,
  probeAntigravityCli,
  validateProfileDir,
} from "./antigravity.ts";
import { claudeLimits } from "./claude-limits.ts";
import { lookAtCodex } from "./codex-sign-in.ts";
import { type Installed, toolSetDrift } from "./installed.ts";
import { lookAtOpencode } from "./opencode.ts";
import { errorName } from "./refusal.ts";
import { now } from "./time.ts";

const SCHEMA = "jig-runner-limits/v1";

export interface LimitsWindow {
  readonly name: string;
  readonly usedPercent: number;
  readonly resetsAtMs: number;
}

interface Limits {
  readonly state: "ok" | "rate-limited" | "credential-revoked" | "unknown";
  readonly resetsAtMs?: number | undefined;
  readonly reason: string;
  readonly windows?: readonly LimitsWindow[] | undefined;
  /** Set when the provider refuses to show this sign-in its usage. */
  readonly cause?: "not-permitted" | undefined;
}

/** How long the native Antigravity client may take to say whether it is signed in. */
const ANTIGRAVITY_LOOK_MS = 15_000;

/** Whether Antigravity's own sign-in serves; it names no limit beforehand. */
async function antigravityLimits(
  program: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<Limits> {
  const problem =
    validateProfileDir(env[ANTIGRAVITY_PROFILE_ENV]) ??
    (await probeAntigravityCli({
      program,
      probeEnv: agentEnv(env, "antigravity"),
      deadlineAtMs: now() + ANTIGRAVITY_LOOK_MS,
    }));
  if (problem === undefined)
    return {
      state: "unknown",
      reason: "signed in; antigravity names no limit beforehand",
    };
  return "code" in problem && problem.code === "credential-revoked"
    ? { state: "credential-revoked", reason: problem.reason }
    : {
        state: "unknown",
        reason: "reason" in problem ? problem.reason : "the look ended",
      };
}

async function limitsOf(
  id: string | undefined,
  installed: Installed,
  env: Readonly<Record<string, string | undefined>>,
  fetchImpl?: typeof fetch,
): Promise<Limits> {
  if (id === "claude") return claudeLimits(env, fetchImpl);
  if (id !== "codex" && id !== "antigravity" && id !== "opencode")
    return { state: "unknown", reason: "this tool cannot be asked beforehand" };
  const tool = installed.record.tools.find((one) => one.id === id);
  if (tool === undefined)
    return { state: "unknown", reason: `${id} is not installed here` };
  // Only the program the install pinned may open the sign-in.
  const drift = toolSetDrift(installed.manifest, tool);
  if (drift !== undefined) return { state: "unknown", reason: drift.reason };
  try {
    if (id === "antigravity") return await antigravityLimits(tool.program, env);
    if (id === "opencode") return await lookAtOpencode(env);
    const look = await lookAtCodex(tool.program, env);
    return look.state === "ok"
      ? {
          state: "ok",
          reason: "the sign-in serves and no limit is reached",
          windows: look.windows,
        }
      : look;
  } catch (error) {
    return {
      state: "unknown",
      reason: `the look at ${id} failed (${errorName(error)})`,
    };
  }
}

/** The line `jig limits` prints. */
export async function limitsLine(
  id: string | undefined,
  installed: Installed,
  env: Readonly<Record<string, string | undefined>>,
  fetchImpl?: typeof fetch,
): Promise<string> {
  const {
    state,
    resetsAtMs = null,
    reason,
    windows = [],
    cause,
  } = await limitsOf(id, installed, env, fetchImpl);
  return JSON.stringify({
    schema: SCHEMA,
    state,
    resetsAtMs,
    reason,
    windows,
    ...(cause ? { cause } : {}),
  });
}
