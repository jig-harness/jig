// Scope: where the installed plugin's `skills/` directory is, for a script that
// asks which skills are installed. The compiled program holds its scripts, not
// the plugin's texts, so the installation record says where those are.
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { runningCompiled } from "../../../../plugin/shared/bun-child.ts";
import { attempt } from "../../../../plugin/shared/outcome.ts";
import { SKILL_PLUGIN_ROOT } from "../../../../plugin/shared/skill-plugin-root.ts";
import { readRecord } from "../installed.ts";
import { jigHome, recordPath } from "../record.ts";
import { guidance } from "../refusal.ts";

/** The installed plugin's skills, or undefined where the shared code finds them beside itself. */
export function pluginSkills(): string | null | undefined {
  if (!runningCompiled()) return undefined;
  const record = readRecord(recordPath(jigHome(process.env.JIG_HOME)), {
    cwd: process.cwd(),
    uid: process.getuid?.(),
  });
  if (!record.ok) {
    process.stderr.write(guidance(record));
    return null;
  }
  const caller = process.env[SKILL_PLUGIN_ROOT];
  const roots = new Set(
    record.value.tools.flatMap(({ pluginRoot }) => {
      const found = attempt("missing", "installed plugin", () =>
        realpathSync(pluginRoot),
      );
      return found.ok ? [found.value] : [];
    }),
  );
  const root =
    caller === undefined && roots.size === 1
      ? roots.values().next().value
      : caller !== undefined && roots.has(caller)
        ? caller
        : undefined;
  return root === undefined ? null : join(root, "skills");
}
