import { hostname } from "node:os";

/** Whether `pid` is alive on `host`, without loading the process runner. */
export function pidAlive(pid: number, host: string): boolean {
  if (host !== "" && host !== hostname()) return true;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  return true;
}
