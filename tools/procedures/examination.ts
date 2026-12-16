/**
 * The examination of a host: what it brings to a confinement, the probes run
 * in it, and a check runner only when every probe was denied. A part that is
 * missing is named and nothing takes its place.
 */
import { readFileSync } from "node:fs";
import {
  attempt,
  failed,
  ok,
  type Outcome,
} from "../../plugin/shared/outcome.ts";
import { sha256 } from "./canonical.ts";
import type { CheckRunner } from "./contract.ts";
import { findHost } from "./host.ts";
import type { Profile, Seam } from "./launch.ts";
import type { ProbeResult } from "./probe-report.ts";
import { runProbes } from "./probes.ts";
import { checkRunner } from "./runner.ts";
import { type ConfinementLimits, DEFAULT_LIMITS } from "./sandbox.ts";
import { syscallFilter } from "./seccomp.ts";

interface ExaminationOptions {
  limits?: ConfinementLimits | undefined;
  signal?: AbortSignal | undefined;
  /** The runtime checks run with; this process's own unless a test brings another. */
  bun?: string | undefined;
  /** A hole made on purpose, so a test sees that the probes find it. */
  seam?: Seam | undefined;
}

export interface Examination {
  /** What was tried; empty when a missing part left nothing to try it in. */
  probes: ProbeResult[];
  /** The runner of a host that denied everything, or why this one has none. */
  runner: Outcome<CheckRunner, "not-confined">;
}

/** Everything a launch is started with, or the part this host does not have. */
function measure({
  limits = DEFAULT_LIMITS,
  bun,
}: ExaminationOptions): Outcome<Profile, "not-confined"> {
  for (const [name, value] of Object.entries(limits))
    if (!Number.isSafeInteger(value) || value <= 0)
      return failed(
        "not-confined",
        `the limit ${name} is ${value}, not a positive whole number`,
      );
  const host = findHost(bun);
  if (!host.ok) return host;
  const filter = syscallFilter(host.value.architecture);
  if (!filter.ok) return filter;
  const runtime = attempt("not-confined", "the runtime could not be read", () =>
    host.value.runtime.map((file) => ({
      ...file,
      sha256: sha256(readFileSync(file.source)),
    })),
  );
  if (!runtime.ok) return runtime;
  return ok({
    host: host.value,
    limits,
    filter: filter.value,
    runtime: runtime.value,
  });
}

/** Examine this host. Nothing of an examination outlives it but the runner. */
export async function examineHost(
  options: ExaminationOptions = {},
): Promise<Examination> {
  const profile = measure(options);
  if (!profile.ok) return { probes: [], runner: profile };
  // The identity is taken first, so a program replaced while the probes run
  // is a change the runner notices.
  const runner = checkRunner(profile.value);
  if (!runner.ok) return { probes: [], runner };
  const probes = await runProbes(profile.value, options);
  if (!probes.ok) return { probes: [], runner: probes };
  const open = probes.value.filter(({ denied }) => !denied);
  return {
    probes: probes.value,
    runner:
      open.length === 0
        ? runner
        : failed(
            "not-confined",
            `a check would not be denied: ${open.map(({ name, detail }) => `${name} (${detail})`).join("; ")}`,
          ),
  };
}
