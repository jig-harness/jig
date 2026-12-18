/**
 * The check runner of one measured host. Its identity is a digest of all that
 * decides how a check is confined: the profile with its limits, its arguments
 * and its filter, the host programs that enforce it, the runtime and the
 * kernel. Every run takes the identity again, so a host that changed since it
 * was verified confines nothing until it is verified once more.
 */
import { readFileSync } from "node:fs";
import {
  attempt,
  failed,
  JigError,
  ok,
  type Outcome,
} from "../../plugin/shared/outcome.ts";
import { digestOf, sha256 } from "./canonical.ts";
import type { CheckOutput, CheckRunner, RunnerCode } from "./contract.ts";
import { hostIdentity } from "./host.ts";
import {
  type ConfinedRun,
  launchConfined,
  type Profile,
  type StagedRuntime,
} from "./launch.ts";
import { decodeOutput, DROPPED } from "./output.ts";
import { PROFILE_VERSION, sandboxArguments, scopeCommand } from "./sandbox.ts";

function identityOf({
  host,
  limits,
  filter,
  runtime,
}: Profile): Outcome<string, "not-confined"> {
  const programs = hostIdentity(host);
  if (!programs.ok) return programs;
  for (const copy of runtime) {
    const current = attempt(
      "not-confined",
      "a runtime the confinement needs could not be read",
      () => sha256(readFileSync(copy.source)),
    );
    if (!current.ok) return current;
    if (current.value !== copy.sha256)
      return failed(
        "not-confined",
        "a runtime the confinement needs has changed since this host was verified",
      );
  }
  return ok(
    digestOf({
      version: PROFILE_VERSION,
      limits,
      filter: sha256(filter.program),
      // What every launch has in common.
      command: scopeCommand({
        programs: host.programs,
        unit: "",
        limits,
        lifetimeMs: 0,
        program: "",
      }),
      sandbox: sandboxArguments({ limits, mounts: [], masks: [] }),
      host: programs.value,
      // The measured digests of the runtime that every launch mounts.
      runtime: runtime.map(({ target, sha256: digest }) => ({
        target,
        sha256: digest,
      })),
    }),
  );
}

/** Why a check that ended by itself gave no output, in words of the runner's own. */
function unsuccessful(status: number): string {
  if (status === 128 + 9)
    return "the check was ended by signal 9, as the kernel does at its memory bound";
  return status > 128
    ? `the check was ended by signal ${status - 128}`
    : `the check exited with status ${status}`;
}

/** What a caller gets of a run. */
function answerTo(
  { end, status, stdout, stderr, durationMs }: ConfinedRun,
  { limits }: Profile,
): Outcome<CheckOutput, RunnerCode> {
  if (end === "timeout")
    return failed("timeout", "the check did not end within its time");
  if (end === "cancelled")
    return failed("cancelled", "the check was cancelled");
  if (end === "too-large")
    return failed(
      "too-large",
      `the check printed more than ${limits.outputBytes} bytes`,
    );
  // What the check said is raw, so it is the failure's cause and no part of
  // its reason.
  if (status !== 0)
    return failed(
      "check-failed",
      unsuccessful(status),
      new JigError(
        "check-diagnostics",
        new TextDecoder().decode(stderr.bytes) +
          (stderr.exceeded ? DROPPED : ""),
      ),
    );
  const texts = decodeOutput(stdout, stderr);
  return texts.ok ? ok({ ...texts.value, durationMs }) : texts;
}

/** The runner for `profile`, on the host as it is now. */
export function checkRunner(
  profile: Profile,
  options: { runtime?: StagedRuntime } = {},
): Outcome<CheckRunner, "not-confined"> {
  const measured = identityOf(profile);
  if (!measured.ok) return measured;
  const identity = measured.value;
  return ok({
    identity,
    async run(launch) {
      const now = identityOf(profile);
      if (!now.ok) return now;
      if (now.value !== identity)
        return failed(
          "not-confined",
          "a program the confinement needs has changed since this host was verified",
        );
      const run = await launchConfined(
        profile,
        launch,
        options.runtime === undefined ? {} : { runtime: options.runtime },
      );
      return run.ok ? answerTo(run.value, profile) : run;
    },
  });
}
