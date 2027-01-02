// Scope: where the installed plugin's `skills/` directory is, for a script that
// asks which skills are installed. The compiled program holds its scripts, not
// the plugin's texts, so the installation record says where those are.
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { runningCompiled } from "../../../../plugin/shared/bun-child.ts";
import { attempt } from "../../../../plugin/shared/outcome.ts";
import { SKILL_PLUGIN_ROOT } from "../../../../plugin/shared/skill-plugin-root.ts";
import { readRecord } from "../installed.ts";
import { jigHome, recordPath } from "../record.ts";
import { guidance, incompatible, ok, type Outcome } from "../refusal.ts";

/** The plugin copy selected by the launcher, or `jig`'s own, which has the texts of the scripts this program holds. */
export function installedPlugin(): Outcome<string> {
  if (!runningCompiled())
    return ok(join(import.meta.dir, "..", "..", "..", "..", "plugin"));
  const record = readRecord(recordPath(jigHome(process.env.JIG_HOME)), {
    cwd: process.cwd(),
    uid: process.getuid?.(),
  });
  if (!record.ok) return record;
  const caller = process.env[SKILL_PLUGIN_ROOT];
  const roots = new Set(
    [
      record.value.plugin.path,
      ...record.value.tools.map(({ pluginRoot }) => pluginRoot),
    ].flatMap((pluginRoot) => {
      const found = attempt("missing", "installed plugin", () =>
        realpathSync(pluginRoot),
      );
      return found.ok ? [found.value] : [];
    }),
  );
  const root =
    caller === undefined
      ? roots.values().next().value
      : caller !== undefined && roots.has(caller)
        ? caller
        : undefined;
  return root !== undefined && existsSync(join(root, "skills"))
    ? ok(root)
    : incompatible(
        "the installation record does not identify a usable Jig plugin",
      );
}

/** The installed plugin's skills, or undefined where shared code finds them beside itself. */
export function pluginSkills(): string | null | undefined {
  if (!runningCompiled()) return undefined;
  const root = installedPlugin();
  if (root.ok) return join(root.value, "skills");
  process.stderr.write(guidance(root));
  return null;
}
