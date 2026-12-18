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
import { type Profile, type Seam, stageRuntime } from "./launch.ts";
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
  /** Keep the verified staged runtime across launches in the caller's bounded scope; receives its cleanup callback when confined. */
  keepRuntime?: ((remove: () => void) => void) | undefined;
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
  const staged =
    options.keepRuntime === undefined ? null : stageRuntime(profile.value);
  if (staged !== null && !staged.ok)
    return {
      probes: [],
      runner: failed(
        "not-confined",
        `no check can be confined: ${staged.failure.reason}`,
        staged.failure.cause,
      ),
    };
  const runtimeMounts = staged?.ok ? staged.value.mounts : undefined;
  const release = () => {
    if (staged?.ok) staged.value.remove();
  };
  let kept = false;
  try {
    // The identity is taken first, so a program replaced while the probes run
    // is a change the runner notices.
    const runner = checkRunner(
      profile.value,
      runtimeMounts === undefined ? {} : { runtimeMounts },
    );
    if (!runner.ok) return { probes: [], runner };
    const probes = await runProbes(
      profile.value,
      runtimeMounts === undefined ? options : { ...options, runtimeMounts },
    );
    if (!probes.ok) return { probes: [], runner: probes };
    const open = probes.value.filter(({ denied }) => !denied);
    if (open.length > 0)
      return {
        probes: probes.value,
        runner: failed(
          "not-confined",
          `a check would not be denied: ${open.map(({ name, detail }) => `${name} (${detail})`).join("; ")}`,
        ),
      };
    if (staged?.ok) {
      options.keepRuntime?.(staged.value.remove);
      kept = true;
    }
    return { probes: probes.value, runner };
  } finally {
    if (!kept) release();
  }
}
