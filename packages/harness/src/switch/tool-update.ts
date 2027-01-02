// Scope: the last step of an upgrade: asking each agent tool to update its
// own copy of the plugin, which serves a person's sessions. The set in force
// does not depend on it, so a failure is reported and changes nothing else.
import { HarnessError, PLUGIN_ID } from "../plugin-tools/harness-command.ts";
import {
  type Harness,
  installed,
  updatable,
  upgradeHarnesses,
} from "../plugin-tools/harness.ts";
import type { MachineResult } from "../path-command.ts";
import type { InstallationRecord } from "../record.ts";
import { errorName } from "../refusal.ts";

/** Why a tool is not asked: an upgrade gives no tool a plugin that it did not have, and one that cannot say what it has failed. */
function unasked(
  only: Harness,
  program: string,
): Pick<MachineResult, "outcome" | "detail"> | undefined {
  try {
    return installed(only, program) === null
      ? { outcome: "skipped", detail: "it has no plugin of its own" }
      : undefined;
  } catch (error) {
    return {
      outcome: "failed",
      detail: error instanceof HarnessError ? error.message : errorName(error),
    };
  }
}

/** One result for each recorded tool; those that load the plugin by themselves are asked. */
export function updateToolPlugins({
  tools,
}: InstallationRecord): MachineResult[] {
  return tools.flatMap(({ id, program }) => {
    const only = updatable(id);
    if (only === undefined) return [];
    const target = `${id}'s own ${PLUGIN_ID}`;
    const why = unasked(only, program);
    if (why !== undefined) return [{ target, ...why }];
    return upgradeHarnesses(
      // The source of a fresh install only; an update stays where the tool's marketplace is.
      {
        source: "",
        explicit: false,
        defaulted: true,
        only,
        programs: { [only]: program },
      },
      (line) => process.stderr.write(`jig: ${line}\n`),
    ).map(
      ({ outcome, detail, version }): MachineResult => ({
        target,
        outcome:
          outcome === "failed" || outcome === "missing"
            ? "failed"
            : outcome === "unchanged" || outcome === "present"
              ? "unchanged"
              : outcome === "skipped"
                ? "skipped"
                : "refreshed",
        detail: version ?? detail,
      }),
    );
  });
}
