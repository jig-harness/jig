// Scope: `jig skill [--cwd <directory>] <skill> <script> [arguments...]`: one
// script of a skill, run inside the harness in the current checkout or the
// named directory. The skill texts and the scripts themselves start every
// script this way. A script that only reads needs no installed set and no
// network of its own; anything it publishes is first proven again
// (`local/publication.ts`).
import { registerSignalHandler } from "../../../../plugin/shared/cleanup.ts";
import { attempt } from "../../../../plugin/shared/outcome.ts";
import { guardPublications } from "../../../../plugin/shared/outbound/publication.ts";
import { MANAGED_MARK, personEnv } from "../agent-env.ts";
import type { Place } from "../installed.ts";
import { installedGuard } from "../local/publication.ts";
import { admissionFor } from "../local/run.ts";
import {
  errorName,
  exitCodeOf,
  guidance,
  ok,
  type Outcome,
  type Refusal,
  refuse,
} from "../refusal.ts";
import { findInstalledPlugin } from "../shared/plugin-version.ts";
import { installedPlugin } from "./plugin-skills.ts";
import { runScript, scriptCall, USAGE } from "./run.ts";

// The program was built from a checkout, whose plugin names no release.
findInstalledPlugin(() => {
  const plugin = installedPlugin();
  return plugin.ok ? plugin.value : null;
});

const refused = (refusal: Refusal): number => {
  process.stderr.write(guidance(refusal));
  return exitCodeOf(refusal.code);
};

/** The arguments after `--cwd <directory>`, with this process moved there. */
function moved(args: readonly string[]): Outcome<readonly string[]> {
  if (args[0] !== "--cwd") return ok(args);
  const entered = attempt("invalid-request", "--cwd", () =>
    process.chdir(args[1] ?? ""),
  );
  return entered.ok
    ? ok(args.slice(2))
    : refuse(
        "invalid-request",
        `${USAGE}; that directory cannot be entered (${errorName(entered.failure.cause)})`,
      );
}

/** Runs the script the arguments name and returns its exit code. */
export async function runSkill(
  args: readonly string[],
  place: () => Place,
): Promise<number> {
  if (process.env[MANAGED_MARK] !== undefined)
    return refused(
      refuse("effect-forbidden", "a managed worker runs no local script"),
    );
  const command = moved(args);
  if (!command.ok) return refused(command);
  const call = await scriptCall(command.value);
  if (!call.ok) return refused(call);
  if (call.value.skill === "audit") {
    const { auditDataProblem } = await import("./audit/lib/shipped.ts");
    const problem = auditDataProblem();
    if (problem !== undefined) return refused(problem);
  }
  const stopped = new AbortController();
  using _cancellation = registerSignalHandler(() => stopped.abort());
  guardPublications(
    installedGuard(place(), (installed, at, env, signal) =>
      admissionFor(
        installed,
        at,
        personEnv(env),
        AbortSignal.any([stopped.signal, signal]),
      ),
    ),
  );
  return await runScript(call.value);
}
