import { closeSync, lstatSync, openSync, readSync } from "node:fs";
import { basename, join } from "node:path";

/** What the artifact must not hold, relative to its `plugin/`. */
export const RETIRED_PATHS = [
  "jig.ts",
  "budget",
  "gc",
  "runtime/launcher.ts",
  "runtime/released-copy.ts",
  "runtime/verbs.ts",
  "runtime/verb-commands.ts",
  "runtime/doctor.ts",
  "runtime/upgrade.ts",
  "runtime/upgrade-record.ts",
  "runtime/upgrade-stamp.ts",
  "runtime/scheduled-upgrade.ts",
  "runtime/refresh.ts",
  "runtime/job-status.ts",
  "runtime/path-command.ts",
  "runtime/launcher-call.ts",
  "runtime/launcher-files.ts",
  "runtime/codex-hook.ts",
  "runtime/harness.ts",
  "runtime/harness-command.ts",
  "runtime/harness-source.ts",
  "runtime/scoped-installs.ts",
  "shared/conflicts",
];

const SKILL_CODE_DIR = /^skills\/[^/]+\/(?:scripts|lib)(?:\/|$)/;
const SKILL_ASSET =
  /\.(?:md|txt|json|ya?ml|toml|ini|csv|tsv|xml|svg|png|jpe?g|gif|webp|pdf)$/i;
const SKILL_TEMPLATE = /^skills\/[^/]+\/templates\//;
const EXTENSIONLESS_TEMPLATES = new Set([
  "Containerfile",
  "Dockerfile",
  "Makefile",
  "justfile",
]);

/** A skill may carry data formats and named templates for consumer files. */
function skillAsset(path: string): boolean {
  return (
    SKILL_ASSET.test(path) ||
    (SKILL_TEMPLATE.test(path) && EXTENSIONLESS_TEMPLATES.has(basename(path)))
  );
}

/** Detect executable assets even when the file name suggests documentation. */
function executable(file: string): boolean {
  const stat = lstatSync(file);
  if (!stat.isFile() || (stat.mode & 0o111) !== 0) return true;
  const fd = openSync(file, "r");
  try {
    const prefix = Buffer.alloc(2);
    return (
      readSync(fd, prefix, 0, prefix.length, 0) === 2 &&
      prefix.toString() === "#!"
    );
  } finally {
    closeSync(fd);
  }
}

/** Whether a written artifact path contains code that belongs to the harness. */
export function outsidePluginLayout(artifact: string, path: string): boolean {
  if (!path.startsWith("plugin/")) return false;
  const local = path.slice("plugin/".length);
  if (
    RETIRED_PATHS.some(
      (retired) => local === retired || local.startsWith(`${retired}/`),
    )
  )
    return true;
  return (
    local.startsWith("skills/") &&
    (SKILL_CODE_DIR.test(local) ||
      !skillAsset(local) ||
      executable(join(artifact, path)))
  );
}
