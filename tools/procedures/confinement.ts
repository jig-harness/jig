/**
 * Confined checks for a caller: `verifyConfinement` examines this host and
 * gives the only runner there is, once everything a check must not reach was
 * tried from inside the sandbox and denied. A check it runs has no network,
 * no file, process, credential or name of the host, one writable directory
 * that is gone afterwards, and the limits it was verified with. A host that
 * cannot hold all of that gets no runner and no weaker one.
 *
 * `bun tools/procedures/verify-host.ts` prints the same examination.
 */
import { ok, type Outcome } from "../../plugin/shared/outcome.ts";
import type { CheckRunner } from "./contract.ts";
import { examineHost } from "./examination.ts";
import type { ProbeResult } from "./probe-report.ts";
import type { ConfinementLimits } from "./sandbox.ts";

export type { ProbeResult } from "./probe-report.ts";
export { type ConfinementLimits, DEFAULT_LIMITS } from "./sandbox.ts";

/**
 * Verify this host and give its check runner with everything that was tried,
 * all of it denied; or say what the host lacks.
 */
export async function verifyConfinement(
  options: { limits?: ConfinementLimits; signal?: AbortSignal } = {},
): Promise<
  Outcome<{ runner: CheckRunner; probes: ProbeResult[] }, "not-confined">
> {
  // Named one by one: whatever else an object carries is not an option.
  const { limits, signal } = options;
  const { probes, runner } = await examineHost({ limits, signal });
  return runner.ok ? ok({ runner: runner.value, probes }) : runner;
}
