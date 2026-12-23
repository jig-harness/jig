/** Interactive Antigravity detection has no bearing on whether Jig can launch it. */
import { processTable } from "../process-table.ts";
import type { AgentHarness, HostEnvironment } from "./port.ts";

const NAME = "antigravity";

/**
 * The first command word can be a quoted executable path. Only the agy CLI
 * is agent evidence: the IDE process also hosts plain terminals.
 */
function isAntigravityCli(args: string): boolean {
  const word = /^(?:"([^"]+)"|(\S+))/.exec(args);
  const command = word?.[1] ?? word?.[2] ?? "";
  return /(?:^|[/\\])agy(?:\.exe)?$/i.test(command);
}

/** Antigravity CLI commands can inherit no session variables. Look for an agy ancestor. */
async function runningSession(
  _env: HostEnvironment,
  snapshot = processTable,
  parent = process.ppid,
) {
  const rows = new Map((await snapshot(2))?.map((row) => [row.pid, row]));
  for (let pid = parent, depth = 0; pid > 1 && depth < 32; depth++) {
    const row = rows.get(pid);
    if (row === undefined) break;
    if (isAntigravityCli(row.args)) return { session: `pid:${pid}` };
    pid = row.ppid;
  }
  // A terminal variable alone names where the shell runs, not an agent session.
  return null;
}

export const antigravitySessionReader = {
  name: NAME,
  runningSession,
} satisfies Pick<AgentHarness, "name" | "runningSession">;
