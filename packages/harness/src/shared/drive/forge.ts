/**
 * The forge calls shared by the drive and the follow-up, each through
 * `ghCall`'s deadline: one call's output, or why it failed.
 */
import { ghCall } from "../../../../../plugin/shared/drive/proc.ts";

/** Why a call did not run: the caller's signal had already stopped it. */
export const abortReason = (signal: AbortSignal | undefined): string | null =>
  signal?.aborted ? "the collector deadline passed" : null;

/** One forge call's output, or why it failed: its exit and last error line. `timeoutSec` shortens the call's deadline. */
export async function forge(
  args: string[],
  stdin?: string,
  timeoutSec?: number,
  signal?: AbortSignal,
): Promise<
  { ok: true; stdout: string } | { ok: false; why: string; unsent?: true }
> {
  const aborted = abortReason(signal);
  if (aborted !== null) return { ok: false, why: aborted, unsent: true };
  // A signal that fires while the call runs ends the child, so the call does not outlive the caller's deadline.
  let stop: (() => void) | undefined;
  const r = await ghCall(args, {
    stderr: "pipe",
    ...(stdin === undefined ? {} : { stdin }),
    ...(timeoutSec === undefined ? {} : { timeoutSec }),
    ...(signal === undefined
      ? {}
      : {
          signal,
          onSpawn: (handle) => {
            stop = () => void handle.stop();
            if (signal.aborted) stop();
            else signal.addEventListener("abort", stop, { once: true });
          },
        }),
  }).finally(() => {
    if (stop !== undefined) signal?.removeEventListener("abort", stop);
  });
  if (r.code === 0) return { ok: true, stdout: r.stdout };
  return {
    ok: false,
    why: exitWhy(r),
    ...(r.held !== undefined || r.spawnFailed ? { unsent: true } : {}),
  };
}

/** Why a forge call failed: its exit and last error line. */
export function exitWhy(r: { code: number; stderr: string }): string {
  const tail = r.stderr.trim().split("\n").at(-1) ?? "";
  return `gh exited ${r.code}${tail === "" ? "" : `: ${tail}`}`;
}
