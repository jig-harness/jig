/** Interactive Antigravity detection has no bearing on whether Jig can launch it. */
import { processTable } from "../process-table.ts";
import type { AgentHarness, HostEnvironment } from "./port.ts";

const NAME = "antigravity";

/** The first command word can be a quoted executable path. */
function antigravityProgram(args: string): "cli" | "ide" | null {
  const word = /^(?:"([^"]+)"|(\S+))/.exec(args);
  const command = word?.[1] ?? word?.[2] ?? "";
  if (/(?:^|[/\\])agy(?:\.exe)?$/i.test(command)) return "cli";
  if (
    /(?:^|[/\\])antigravity(?:\.exe)?$/i.test(command) ||
    command.includes("/Antigravity.app/Contents/MacOS/")
  )
    return "ide";
  return null;
}

/** Antigravity CLI commands can inherit no session variables. Look for an agy ancestor. */
async function runningSession(
  env: HostEnvironment,
  snapshot = processTable,
  parent = process.ppid,
) {
  const rows = new Map((await snapshot(2))?.map((row) => [row.pid, row]));
  for (let pid = parent, depth = 0; pid > 1 && depth < 32; depth++) {
    const row = rows.get(pid);
    if (row === undefined) break;
    const program = antigravityProgram(row.args);
    if (program !== null)
      return { session: program === "cli" ? `pid:${pid}` : null };
    pid = row.ppid;
  }
  // An IDE terminal can identify Antigravity without exposing the agent process.
  return env.TERM_PROGRAM?.toLowerCase() === NAME ? { session: null } : null;
}

export const antigravitySessionReader = {
  name: NAME,
  runningSession,
} satisfies Pick<AgentHarness, "name" | "runningSession">;
