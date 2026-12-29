/** The probe a working-directory scan runs on this host (`shared/process-cwd.ts`). */
import type { AsyncProbeRun } from "../../../shared/process-cwd.ts";

/**
 * The probe the cwd scan runs on this host, without blocking the event loop
 * every repository's observe shares. Messages stay untranslated: the scan
 * reads some of them as text.
 */
export function localProbe(timeoutSec: number): AsyncProbeRun {
  return async (argv, cwd, limitSec) => {
    // Loading the process runner installs its process-wide cleanup handlers.
    // The dashboard imports the outcome log merely to read it, so defer that
    // runner until this host actually starts a probe.
    const { run } = await import("../../../shared/proc.ts");
    const result = await run(argv, {
      timeoutSec: Math.min(timeoutSec, limitSec ?? timeoutSec),
      env: { ...process.env, LC_ALL: "C", LANGUAGE: "" },
      ...(cwd === undefined ? {} : { cwd }),
    });
    // A probe a signal ended part way through printed a part of the listing.
    const killed =
      result.spawnFailed ||
      result.timedOut ||
      result.bufferExceeded ||
      result.signal !== undefined;
    return {
      status: killed ? -1 : result.code,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  };
}
