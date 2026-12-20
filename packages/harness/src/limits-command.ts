// Scope: `jig limits <tool>`: what the dispatcher asks before it claims work
// for a runner, so that no attempt is spent on an account that cannot answer.
// One JSON line, exit 0 whatever the state; it starts no agent.
import { lookAtCodex } from "./codex-sign-in.ts";
import { type Installed, toolSetDrift } from "./installed.ts";
import { errorName } from "./refusal.ts";

const SCHEMA = "jig-runner-limits/v1";

interface Limits {
  readonly state: "ok" | "rate-limited" | "credential-revoked" | "unknown";
  readonly resetsAtMs?: number | undefined;
  readonly reason: string;
}

async function limitsOf(
  id: string | undefined,
  installed: Installed,
  env: Readonly<Record<string, string | undefined>>,
): Promise<Limits> {
  if (id !== "codex")
    return { state: "unknown", reason: "this tool cannot be asked beforehand" };
  const tool = installed.record.tools.find((one) => one.id === id);
  if (tool === undefined)
    return { state: "unknown", reason: "codex is not installed here" };
  // Only the program the install pinned may open the sign-in.
  const drift = toolSetDrift(installed.manifest, tool);
  if (drift !== undefined) return { state: "unknown", reason: drift.reason };
  try {
    const look = await lookAtCodex(tool.program, env);
    return look.state === "ok"
      ? { state: "ok", reason: "the sign-in serves and no limit is reached" }
      : look;
  } catch (error) {
    return {
      state: "unknown",
      reason: `the look at codex failed (${errorName(error)})`,
    };
  }
}

/** The line `jig limits` prints. */
export async function limitsLine(
  id: string | undefined,
  installed: Installed,
  env: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  const {
    state,
    resetsAtMs = null,
    reason,
  } = await limitsOf(id, installed, env);
  return JSON.stringify({ schema: SCHEMA, state, resetsAtMs, reason });
}
