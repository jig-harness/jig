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

/** Whether a written artifact path contains code that belongs to the harness. */
export function outsidePluginLayout(path: string): boolean {
  if (!path.startsWith("plugin/")) return false;
  const local = path.slice("plugin/".length);
  if (
    RETIRED_PATHS.some(
      (retired) => local === retired || local.startsWith(`${retired}/`),
    )
  )
    return true;
  if (!local.startsWith("skills/")) return false;
  const assets = local.split("/").slice(2);
  return (
    assets.some((part) => part === "scripts" || part === "lib") ||
    !/\.(?:md|json|yaml|yml)$/.test(local)
  );
}
