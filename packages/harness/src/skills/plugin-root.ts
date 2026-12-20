// Scope: where the installed plugin is, for a script that asks which skills,
// files or newer versions are installed. The compiled program holds its
// scripts, not the plugin's texts, so the installation record says where those
// are; in a checkout they are beside this package.
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { runningCompiled } from "../../../../plugin/shared/bun-child.ts";
import { INVOKING_PLUGIN } from "../../../../plugin/shared/invoking-plugin.ts";
import { attempt } from "../../../../plugin/shared/outcome.ts";
import { readRecord } from "../installed.ts";
import { jigHome, recordPath } from "../record.ts";
import { incompatible, ok, type Outcome } from "../refusal.ts";

/** Where `path` is, or `path` itself when it cannot be resolved. */
function located(path: string): string {
  const real = attempt("missing", "the plugin folder", () =>
    realpathSync(path),
  );
  return real.ok ? real.value : path;
}

/** The installed plugin's directory, or why none can be told: the copy whose launcher ran this invocation when one did, else the record's first. */
export function installedPlugin(): Outcome<string> {
  if (!runningCompiled())
    return ok(join(import.meta.dir, "..", "..", "..", "..", "plugin"));
  const record = readRecord(recordPath(jigHome(process.env.JIG_HOME)), {
    cwd: process.cwd(),
    uid: process.getuid?.(),
  });
  if (!record.ok) return record;
  const invoking = process.env[INVOKING_PLUGIN];
  if (invoking !== undefined && invoking !== "") {
    const own = located(invoking);
    const tool = record.value.tools.find(
      (entry) => located(entry.pluginRoot) === own,
    );
    if (tool === undefined)
      return incompatible(
        `the plugin that ran the harness (${invoking}) is not one the installation record names; install the harness again`,
      );
    // An agent tool keeps each version in a directory of its own, and an update can remove the recorded one.
    return existsSync(join(own, "skills"))
      ? ok(own)
      : incompatible(
          `the plugin the installation record names is no longer at ${invoking}; install the harness again`,
        );
  }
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
