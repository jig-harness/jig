// Scope: where the installed plugin is, for a script that asks which skills,
// files or newer versions are installed. The compiled program holds its
// scripts, not the plugin's texts, so the installation record says where those
// are; in a checkout they are beside this package.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { runningCompiled } from "../../../../plugin/shared/bun-child.ts";
import { readRecord } from "../installed.ts";
import { jigHome, recordPath } from "../record.ts";
import { incompatible, ok, type Outcome } from "../refusal.ts";

/** The installed plugin's directory, or why none can be told. */
export function installedPlugin(): Outcome<string> {
  if (!runningCompiled())
    return ok(join(import.meta.dir, "..", "..", "..", "..", "plugin"));
  const record = readRecord(recordPath(jigHome(process.env.JIG_HOME)), {
    cwd: process.cwd(),
    uid: process.getuid?.(),
  });
  if (!record.ok) return record;
  const root = record.value.tools[0]?.pluginRoot;
  if (root === undefined)
    return incompatible("the installation record names no plugin");
  // An agent tool keeps each version in a directory of its own, and an update can remove the recorded one.
  return existsSync(join(root, "skills"))
    ? ok(root)
    : incompatible(
        `the plugin the installation record names is no longer at ${root}; install the harness again`,
      );
}
