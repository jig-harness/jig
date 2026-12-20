// Scope: where the installed plugin's `skills/` directory is, for a script that
// asks which skills are installed. The compiled program holds its scripts, not
// the plugin's texts, so the installation record says where those are.
import { join } from "node:path";
import { runningCompiled } from "../../../../plugin/shared/bun-child.ts";
import { readRecord } from "../installed.ts";
import { jigHome, recordPath } from "../record.ts";
import { guidance } from "../refusal.ts";

/** The installed plugin's skills, or undefined where the shared code finds them beside itself. */
export function pluginSkills(): string | undefined {
  if (!runningCompiled()) return undefined;
  const record = readRecord(recordPath(jigHome(process.env.JIG_HOME)), {
    cwd: process.cwd(),
    uid: process.getuid?.(),
  });
  if (!record.ok) process.stderr.write(guidance(record));
  const root = record.ok ? record.value.tools[0]?.pluginRoot : undefined;
  // No record names no plugin: nothing in it can answer a skill name.
  return join(root ?? "/nonexistent", "skills");
}
