// Scope: change-aware check scoping for scripts/gates.ts.
//
// Determines which checks a change owes from the repository's change-area
// catalog (.config/change-areas.yaml):
//   - a change whose every file belongs to the docs profile (and holds no
//     code-checked extension, catalog edit or gate script) runs the docs checks
//     and the generated-file checks it touches, skipping code scanners,
//     deadcode, audit, quality, build and the package gate;
//   - the plugin validator runs when plugin, manifest, marketplace or plugin
//     build/check inputs change, and on full runs and pushes to main;
//   - generated-file checks run for the generators whose source or outputs
//     changed (declaration checks always run), and every generator runs on full
//     runs, pushes to main, nightly and catalog/runner changes.
//
// Fails closed: an unreadable git diff, empty diff, invalid catalog or
// unmatched path keeps the full check set.
import {
  changedFilesFromWorktree,
  defaultGitRunner,
} from "../plugin/skills/change-areas/scripts/lib/resolve.ts";
import { swallow } from "../plugin/shared/errors.ts";
import {
  CATALOG,
  changedFiles,
  type Document,
  manualPlanChange,
  validDocument,
} from "./change-areas.ts";
import { checkGeneratedFiles } from "./check-generated-files.ts";
import { checkPlugin } from "./check-plugin.ts";
import type { RunnableStage } from "./gates-runner.ts";

/**
 * Git ref a CI pull-request run diffs against (`HEAD^1` in gates.yml).
 * Unset on pushes to main and nightly runs, which therefore run every check.
 */
export const BASE_ENV = "JIG_GATES_BASE";

/** Stage names that belong to a docs-only run (plus any touched generators). */
export const DOCS_CHECK_NAMES: ReadonlySet<string> = new Set([
  "bun scripts/check-context-budget.ts",
  "bun scripts/check-md-links.ts",
  "bun scripts/check-instruction-paths.ts",
  "bun scripts/check-skill-fallbacks.ts",
  "bun scripts/check-md-tables.ts",
  "bun scripts/check-glossary-coverage.ts",
  "bun scripts/check-no-tracker-refs.ts",
  "bun scripts/check-licences.ts",
  "bun scripts/check-lifecycle-map.ts",
  "bun scripts/check-changelog.ts",
  "bun scripts/check-audit-fit.ts",
  "bun scripts/change-areas.ts --check",
  "bun scripts/check-generated-files.ts",
  "bun scripts/check-roadmap.ts",
  "bun scripts/check-voice.ts",
]);

/** Extensions checked by Biome, TypeScript, Fallow or the source-size ratchet. */
const CODE_CHECKED_EXT = /\.(?:[cm]?[jt]sx?|json|css|astro|html|sh)$/i;

const GENERATED_CHECK_STAGE = "bun scripts/check-generated-files.ts";
const PLUGIN_CHECK_STAGE = "bun scripts/check-plugin.ts";

const normalize = (files: readonly string[]): string[] =>
  files.map((file) => file.replaceAll("\\", "/"));

const PLUGIN_PREFIXES = ["plugin/", ".claude-plugin/", ".agents/", "lib/"];
const PLUGIN_EXACT_FILES = new Set([
  "tools/plugin/artifact.ts",
  "scripts/check-plugin.ts",
  "package.json",
  "bun.lock",
  "mise.toml",
  ".github/workflows/gates.yml",
]);

/** Whether the change touches the plugin, its manifests, marketplaces or check. */
export function touchesPlugin(files: readonly string[]): boolean {
  return normalize(files).some(
    (file) =>
      PLUGIN_EXACT_FILES.has(file) ||
      PLUGIN_PREFIXES.some((prefix) => file.startsWith(prefix)),
  );
}

/** Whether a change alters the catalog or generated-file runner itself. */
export function allGeneratedNeeded(files: readonly string[]): boolean {
  return normalize(files).some(
    (file) =>
      file === CATALOG ||
      file === "scripts/check-generated-files.ts" ||
      file.startsWith(
        "modules/M2-generated-artifact-freshness/reference/inventory/",
      ),
  );
}

/**
 * Whether every changed file stays strictly inside the docs profile with no
 * code-checked extension, catalog edit or gate script. Fails closed.
 */
export function isDocsOnlyChange(
  files: readonly string[],
  doc: Document,
): boolean {
  const normalized = normalize(files);
  if (normalized.length === 0) return false;
  if (
    normalized.some(
      (file) =>
        file === CATALOG ||
        file.startsWith("scripts/") ||
        file.startsWith(".github/") ||
        CODE_CHECKED_EXT.test(file),
    )
  )
    return false;
  const { validation, unmatched } = manualPlanChange(normalized, doc);
  if (unmatched.length > 0) return false;
  return (
    validation.profiles.length > 0 &&
    validation.profiles.every((profile) => profile === "docs")
  );
}

function isCi(env: Record<string, string | undefined>): boolean {
  return env.CI === "true" || env.CI === "1" || Boolean(env.GITHUB_ACTIONS);
}

/**
 * Changed files for check scoping, or `null` when a run must stay full
 * (`--full`, CI push/nightly without `JIG_GATES_BASE`, empty diff or git
 * failure).
 */
export function resolveScopedFiles(
  root: string,
  env: Record<string, string | undefined>,
  full: boolean,
): string[] | null {
  if (full) return null;
  const explicitBase = env[BASE_ENV]?.trim();
  if (isCi(env) && !explicitBase) return null;
  try {
    const files = explicitBase
      ? changedFiles(root, explicitBase)
      : changedFilesFromWorktree("origin/main", (args) =>
          defaultGitRunner(["-C", root, ...args]),
        );
    return files.length > 0 ? normalize(files) : null;
  } catch (error) {
    swallow(error, "check scoping could not read changed files, running all");
    return null;
  }
}

export interface ScopedChecksResult {
  stages: RunnableStage[];
  notes: string[];
  docsOnly: boolean;
}

function isTestCommandStage(stage: RunnableStage): boolean {
  return (
    "command" in stage &&
    ((stage.command[0] === "run" && stage.command[1] === "test") ||
      stage.command[0] === "scripts/test.ts")
  );
}

interface StageRewritePolicy {
  docsOnly: boolean;
  includePlugin: boolean;
  scopeGenerated: boolean;
  normalized: string[];
  env: Record<string, string | undefined>;
}

function rewriteStage(
  stage: RunnableStage,
  policy: StageRewritePolicy,
): RunnableStage | null {
  if (
    policy.docsOnly &&
    !DOCS_CHECK_NAMES.has(stage.name) &&
    !isTestCommandStage(stage)
  ) {
    return null;
  }
  if (stage.name === PLUGIN_CHECK_STAGE) {
    if (!policy.includePlugin) return null;
    return {
      name: stage.name,
      asyncHeavy: true,
      check: (r, ctx) =>
        checkPlugin(r, policy.env, { withSlot: ctx?.withSlot }),
    };
  }
  if (stage.name === GENERATED_CHECK_STAGE && policy.scopeGenerated) {
    return {
      name: stage.name,
      asyncHeavy: true,
      check: (r, ctx) =>
        checkGeneratedFiles(r, {
          changedFiles: policy.normalized,
          withSlot: ctx?.withSlot,
        }),
    };
  }
  return stage;
}

/**
 * Narrow a stage list to the checks `files` owes: docs-only changes drop code
 * scanners and heavy code stages; non-docs changes scope generated-file checks
 * and omit the plugin validator when plugin inputs did not change.
 */
export function scopeCheckStages(
  stages: RunnableStage[],
  files: readonly string[],
  doc: Document,
  env: Record<string, string | undefined>,
): ScopedChecksResult {
  const normalized = normalize(files);
  const { unmatched } = manualPlanChange(normalized, doc);
  const docsOnly = isDocsOnlyChange(normalized, doc);
  const policy: StageRewritePolicy = {
    docsOnly,
    includePlugin: !docsOnly && touchesPlugin(normalized),
    scopeGenerated: unmatched.length === 0 && !allGeneratedNeeded(normalized),
    normalized,
    env,
  };
  const notes = docsOnly
    ? [
        `checks scope: docs-only (${normalized.length} changed file${normalized.length === 1 ? "" : "s"})`,
      ]
    : [];
  const scoped = stages
    .map((stage) => rewriteStage(stage, policy))
    .filter((stage): stage is RunnableStage => stage !== null);
  return { stages: scoped, notes, docsOnly };
}

/**
 * Resolve changed files and catalog under `root`, then scope `stages`.
 * Fails closed to `stages` unchanged if files or catalog cannot be read.
 */
export function applyCheckScope(
  stages: RunnableStage[],
  root: string,
  env: Record<string, string | undefined>,
  full: boolean,
): ScopedChecksResult {
  const files = resolveScopedFiles(root, env, full);
  if (!files) return { stages, notes: [], docsOnly: false };
  let doc: Document;
  try {
    doc = validDocument(root);
  } catch (error) {
    swallow(error, "check scoping could not read catalog, running all checks");
    return { stages, notes: [], docsOnly: false };
  }
  return scopeCheckStages(stages, files, doc, env);
}
