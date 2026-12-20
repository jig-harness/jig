// Scope: `jig skill <skill> <script> [arguments...]`: one script of a skill,
// run inside the harness in the current checkout. The skill texts and the
// scripts themselves start every script this way. A script that only reads
// needs no installed set and no network of its own; anything it publishes is
// first proven again (`local/publication.ts`).
import { guardPublications } from "../../../../plugin/shared/outbound/publication.ts";
import { MANAGED_MARK, personEnv } from "../agent-env.ts";
import type { Place } from "../installed.ts";
import { installedGuard } from "../local/publication.ts";
import { admissionFor } from "../local/run.ts";
import { exitCodeOf, guidance, type Refusal, refuse } from "../refusal.ts";
import { runScript, scriptCall } from "./run.ts";

const refused = (refusal: Refusal): number => {
  process.stderr.write(guidance(refusal));
  return exitCodeOf(refusal.code);
};

/** Runs the script the arguments name and returns its exit code. */
export async function runSkill(
  args: readonly string[],
  place: () => Place,
): Promise<number> {
  if (process.env[MANAGED_MARK] !== undefined)
    return refused(
      refuse("effect-forbidden", "a managed worker runs no local script"),
    );
  const call = await scriptCall(args);
  if (!call.ok) return refused(call);
  if (call.value.skill === "audit") {
    const { auditDataProblem } = await import("./audit/lib/shipped.ts");
    const problem = auditDataProblem();
    if (problem !== undefined) return refused(problem);
  }
  guardPublications(
    installedGuard(place(), (installed, at, env) =>
      admissionFor(installed, at, personEnv(env), AbortSignal.timeout(30_000)),
    ),
  );
  return runScript(call.value);
}
