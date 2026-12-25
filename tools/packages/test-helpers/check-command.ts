// Scope: the package check command (`check.ts`) as its tests run it: a process
// of its own in a scratch copy of the workspace.
import { join } from "node:path";

/** Run the command with `CI` set as given ("" leaves it unset). */
export function check(dir: string, ...args: string[]) {
  return checkIn(dir, "", ...args);
}

export function checkIn(
  dir: string,
  ci: string,
  ...args: string[]
): ReturnType<typeof checkWith> {
  return checkWith(dir, ci, {}, ...args);
}

/** Run the command with `CI` and `extra` variables set as given. */
export function checkWith(
  dir: string,
  ci: string,
  extra: Record<string, string>,
  ...args: string[]
) {
  const { CI: _inherited, ...rest } = process.env;
  const run = Bun.spawnSync(
    [process.execPath, join(dir, "tools/packages/check.ts"), ...args],
    {
      cwd: dir,
      env: { ...(ci === "" ? rest : { ...rest, CI: ci }), ...extra },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 200_000,
      killSignal: "SIGKILL",
    },
  );
  return { ...run, text: `${run.stdout.toString()}${run.stderr.toString()}` };
}
