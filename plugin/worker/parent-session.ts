/**
 * The session a worker records as the parent of its run. A harness does not
 * reliably export its own session id into the subprocesses it starts, so the
 * ladder keeps a delegated run attributable to the pass that started it
 * wherever it can: the explicit option first, then the harness's own
 * variable, then the session or launch the dispatcher gave the stage.
 */
import {
  launchOf,
  sessionOf,
  WORKER_CHILD_VARIABLE,
} from "../shared/launched-session.ts";

/** The session variables a harness sets for the process it starts, in precedence. */
const HARNESS_SESSION_VARIABLES = [
  "CLAUDE_CODE_SESSION_ID",
  "CODEX_THREAD_ID",
] as const;

/**
 * The parent session `env` and `explicit` name, in this precedence:
 *
 * 1. `--parent-session`, the id a caller or skill supplies when it knows
 *    which session the worker belongs to;
 * 2. `CLAUDE_CODE_SESSION_ID`, the session a Claude Code process reports;
 * 3. `CODEX_THREAD_ID`, the thread a Codex process reports;
 * 4. `JIG_SESSION_ID`, the session the dispatcher minted for the stage,
 *    which is the one a worker in a harness that exports neither reaches;
 * 5. `JIG_LAUNCH`, the launch record of the stage that started it, so a
 *    dispatched pass keeps its parent linkage even with no session id;
 * 6. `null`, never a fabricated placeholder, as in a shell a person types
 *    the command into.
 *
 * A blank value counts as unset at every tier.
 */
export function parentSessionOf(
  env: Record<string, string | undefined> = process.env,
  explicit?: string,
): string | null {
  const chosen = (explicit ?? "").trim();
  if (chosen !== "") return chosen;
  for (const name of HARNESS_SESSION_VARIABLES) {
    const value = (env[name] ?? "").trim();
    if (value !== "") return value;
  }
  const session = sessionOf(env);
  if (session !== null) return session;
  // A worker's child inherits the stage's launch, which names the stage and
  // not the worker session that is its immediate parent.
  return (env[WORKER_CHILD_VARIABLE] ?? "").trim() !== ""
    ? null
    : launchOf(env);
}
