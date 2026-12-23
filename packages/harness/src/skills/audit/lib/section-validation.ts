import { parseFollowupSettings } from "../../../shared/followup/settings.ts";
import { parseDeclaration } from "../../../shared/gc-declaration.ts";
import { manualOpsLabel } from "../../../shared/owed-steps.ts";
import {
  LOCAL_SECTION_KEYS,
  localSection,
} from "../../../shared/pickup/dispatch-section.ts";
import {
  parkClasses,
  resolveAutonomy,
} from "../../../../../../plugin/shared/autonomy.ts";
import { ExitError } from "../../../../../../plugin/shared/cli.ts";
import { isMapping as isRecord } from "../../../../../../plugin/shared/config-layers.ts";
import { parseReviewConfig } from "../../../../../../plugin/shared/consumer.ts";
import { swallow } from "../../../../../../plugin/shared/errors.ts";
import { checkRules } from "../../../../../../plugin/shared/rule-matcher.ts";
import { parseSpecsConfig } from "../../../../../../plugin/shared/spec/config.ts";
import { ADAPTERS } from "../../../../../../plugin/shared/spec/registry.ts";
import { parseTrackerLabels } from "../../../../../../plugin/shared/tracker-labels.ts";
import { adrConfig } from "../../adr/locate.ts";
import {
  parseChangelogSection,
  resolve as resolveChangelog,
} from "../../../../../../plugin/shared/changelog/config.ts";
import { workingTree } from "../../../../../../plugin/shared/changelog/notes-dir.ts";
import { releasableVersion } from "../../../../../../plugin/shared/changelog/versions.ts";
import { parseCodeStatsConfig } from "../../code-stats/lib/config.ts";
import { sheetRepositories } from "../../decide/lib/overlay.ts";
import {
  settingsRequirement,
  validSettings,
} from "../../design-brief-builder/contracts.ts";
import { parseDocsSettings } from "../../docs/lib/settings.ts";
import { checkGitHubFacets } from "../../../shared/tracker/github/facets.ts";
import { checkJiraFacets } from "../../../shared/tracker/jira/facets.ts";
import { checkLinearFacets } from "../../../shared/tracker/linear-facets.ts";
import { parseRouting } from "../../../../../../plugin/shared/pickup/routing.ts";
import { parseGates } from "../../../shared/pickup/gates.ts";
import { claimSettingsOf } from "../../../shared/pickup/claim-settings.ts";
import { preflightCommandOf } from "../../../shared/pickup/preflight-command.ts";
import {
  claimFromFindings,
  poolClaimFindings,
  servedClaimFindings,
} from "./claim-fit.ts";
import {
  facetsOf,
  parseTrackerConfig,
} from "../../../../../../plugin/shared/tracker/config.ts";
import { checkFacetValue } from "../../../shared/tracker/facets/tracker.ts";
import { parsePostMerge } from "../../../shared/pickup/post-merge.ts";
import { parseWorkTypes } from "../../../../../../plugin/shared/pickup/work-types.ts";
import { parsePrPolicy } from "../../../../../../plugin/shared/drive/pr-policy.ts";
import { parseCodeScanningSeverities } from "../../../shared/review-threads/code-scanning-severity.ts";
import { parseSeverityFormats } from "../../../../../../plugin/shared/drive/severity-formats.ts";
import { journalPath } from "../../../shared/reflection/context.ts";
import {
  checkLensConfig,
  seedLensDir,
} from "../../../shared/review-lenses/lens-config-check.ts";
import { installedPlugin } from "../../plugin-skills.ts";
import { parseReflection } from "../../../shared/reflection/settings.ts";
import { parseObligations } from "../../../shared/conflicts/obligations.ts";
import { readMigrationGroups } from "../../../shared/conflicts/migration-config.ts";
import {
  parseWorkBatchSection,
  sizePointsMismatch,
} from "../../work-batch/lib/policy.ts";
import { at, type Finding, loadSchema, type Schema } from "./schema.ts";

type Config = Record<string, unknown>;

/**
 * The changelog section resolved against the audited repository as the
 * skill's commands resolve it: the changelog and its format, the version
 * source set or derived from the manifests, and, from version files, the one
 * version they all hold, checked as one the release can move in every file.
 */
function changelogValidation(config: Config, root: string): void {
  const section = parseChangelogSection(config.changelog);
  if (section === null) return;
  const read = workingTree(root);
  const resolved = resolveChangelog(root, section, read);
  if (resolved.version.kind === "files")
    releasableVersion(resolved.version, {
      read,
      format: resolved.format,
      tagPrefix: resolved.tagPrefix,
      changelog: read(resolved.changelog) ?? "",
      tags: () => [],
    });
}

/** The batchable sizes the file sets or defaults to; `null` when the labels do not parse. */
function batchSizesOf(config: Config): string[] | null {
  try {
    return parseTrackerLabels(config).batchSizes;
  } catch (e) {
    // The tracker validation below reports the labels themselves.
    swallow(e, "the issue-tracker labels are reported by the tracker check");
    return null;
  }
}

/**
 * `work_batch.size_points` must price exactly the batchable sizes. An error
 * when the repository configures `work_batch`; a warning when it only
 * changed the batchable sizes, since work-batch then refuses to run until the
 * points are set.
 */
export function sizePointsFindings(config: Config): Finding[] {
  // The size points are the cross-field rule's to report.
  const batchSizes = batchSizesOf(config);
  if (batchSizes === null) return [];
  const points = at(config, "work_batch.size_points");
  const keys = isRecord(points) ? Object.keys(points) : null;
  const mismatch = sizePointsMismatch(keys, batchSizes);
  if (mismatch === null) return [];
  return [
    {
      id: "rule:work_batch.size_points",
      severity: at(config, "work_batch") === undefined ? "warning" : "error",
      message: mismatch,
    },
  ];
}

/** The review lenses as a review reads them; the seed lenses' names are unchecked where the plugin that holds them cannot be found. */
function lensFindings(config: Config, root: string): Finding[] {
  const plugin = installedPlugin();
  const unchecked = checkLensConfig(
    root,
    config.review,
    plugin.ok ? seedLensDir(plugin.value) : null,
  );
  return plugin.ok
    ? []
    : unchecked.map((id) => ({
        id: `unchecked:review.lenses:${id}`,
        severity: "info",
        message: `review.lenses names ${id}, and where the Jig plugin is installed is unknown (${plugin.reason}): whether it is one of the plugin's lenses is unchecked`,
      }));
}

/** The ready pool's types against the same facet catalog the tick reads. */
function checkReadyPoolTypes(
  config: Config,
  facets: ReturnType<typeof facetsOf>,
): void {
  const poolTypes = at(config, "dispatch.pool.types");
  if (!Array.isArray(poolTypes)) return;
  for (const type of poolTypes) {
    if (typeof type !== "string") continue;
    try {
      checkFacetValue(facets.type, type);
    } catch (error) {
      throw new ExitError(
        2,
        `dispatch.pool.types: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}

/**
 * The top-level keys of the declared `dispatch` section that set a dispatcher
 * setting: a key counts when some path under it is a schema field the
 * dispatcher reads, not retired, and given a value other than null. An unknown
 * key, an empty mapping or an unset value sets nothing.
 */
function configuredDispatcherKeys(
  declared: Record<string, unknown>,
  schema: Schema,
): string[] {
  const fields = new Set(
    schema.fields
      .filter(
        (field) =>
          field.path.startsWith("dispatch.") &&
          field.read_by.includes("dispatch") &&
          field.deprecated === undefined,
      )
      .map((field) => field.path),
  );
  const sets = (value: unknown, path: string): boolean => {
    if (value === null || value === undefined) return false;
    if (fields.has(path)) return true;
    return (
      isRecord(value) &&
      Object.entries(value).some(([key, child]) =>
        sets(child, `${path}.${key}`),
      )
    );
  };
  return Object.entries(declared)
    .filter(
      ([key, value]) =>
        !LOCAL_SECTION_KEYS.includes(key) && sets(value, `dispatch.${key}`),
    )
    .map(([key]) => key);
}

/**
 * The `dispatch` section's findings: what the local helpers refuse, the
 * settings only the dispatcher reads, and a label prefix that cannot mark
 * pull requests owing steps.
 */
function dispatchFindings(
  config: Config,
  refuse: (skill: string, reason: string) => unknown,
  schema: Schema,
): Finding[] {
  const findings: Finding[] = [];
  const dispatch = localSection(config);
  if (!dispatch.ok) {
    refuse("dispatch", dispatch.failure.reason);
    return findings;
  }
  const declared = isRecord(config.dispatch) ? config.dispatch : {};
  const dispatcherOnly = configuredDispatcherKeys(declared, schema);
  // The dispatcher's own settings (waits, overlap, pool, redrive and the
  // rest) are read by `jig dispatch`, which refuses a value it cannot parse;
  // say so beside the score rather than let silence read as checked.
  if (dispatcherOnly.length > 0)
    findings.push({
      id: "unchecked:dispatch-settings",
      severity: "info",
      message: `dispatch.${dispatcherOnly.join(", dispatch.")} ${dispatcherOnly.length === 1 ? "is" : "are"} read by the dispatcher, which checks the value when it ticks; the audit checks the shape the schema describes, not these values`,
    });
  if (dispatch.value.labels.enabled) {
    const manualOps = manualOpsLabel(config, dispatch.value.labels.prefix);
    if (!manualOps.ok)
      findings.push({
        id: "invalid:manual-ops-label",
        severity: "error",
        message: `dispatch cannot mark pull requests that owe steps: ${manualOps.failure.reason}; its other labels are unaffected`,
      });
  }
  return findings;
}

/**
 * Run each skill's own validation of the file, so the audit refuses what they
 * refuse. Each validator gets the repository's file alone: the user layer and
 * the environment belong to whoever runs the audit, not to the repository.
 */
export function skillValidation(
  config: Config,
  path: string,
  root: string,
  schema: Schema = loadSchema(),
): Finding[] {
  const findings: Finding[] = [];
  const refuse = (skill: string, reason: string) =>
    findings.push({
      id: `rejected:${skill}`,
      severity: "error",
      message: `${skill} refuses the file: ${reason}`,
    });
  const attempt = (skill: string, check: () => unknown) => {
    try {
      check();
    } catch (e) {
      refuse(skill, e instanceof Error ? e.message : String(e));
    }
  };
  attempt("do-item (pull-request policy)", () => parsePrPolicy(config));
  attempt("do-item (post-merge state)", () => parsePostMerge(config));
  attempt("do-item (tracker)", () => {
    parseWorkTypes(config); // refuses a do_issue section before anything else
    const tracker = parseTrackerConfig(config);
    const facets = facetsOf(tracker, root);
    checkReadyPoolTypes(config, facets);
    // The adapters' own offline checks, so --offline refuses what they refuse.
    if (tracker.adapter === "linear") checkLinearFacets(facets);
    if (tracker.adapter === "github") checkGitHubFacets(facets);
    if (tracker.adapter === "jira") checkJiraFacets(facets);
  });
  attempt("do-item (routing)", () => {
    // Accepted, and reported beside the score: each tier on a Judgment
    // family and each family whose tier the repository declares.
    for (const note of parseRouting(config, parseWorkTypes(config)).reported)
      findings.push({
        id: "report:routing.models",
        severity: "info",
        message: note,
      });
  });
  attempt("do-item (claim)", () => {
    claimSettingsOf(config);
    preflightCommandOf(config);
  });
  findings.push(...claimFromFindings(config));
  findings.push(...servedClaimFindings(config));
  findings.push(...poolClaimFindings(config));
  attempt("do-item (spec resolver)", () =>
    parseSpecsConfig(
      config.specs,
      ADAPTERS.map((a) => a.name),
    ),
  );
  const followup = parseFollowupSettings(config);
  if (!followup.ok) refuse("followup", followup.failure.reason);
  attempt("resolve-review-comments", () => parseReviewConfig(config.review));
  attempt("drive-pr (severity formats)", () => {
    const review = config.review;
    if (typeof review === "object" && review !== null && !Array.isArray(review))
      parseSeverityFormats((review as Config).severity_formats);
  });
  attempt("resolve-review-comments (code-scanning severities)", () => {
    const review = config.review;
    if (typeof review === "object" && review !== null && !Array.isArray(review))
      parseCodeScanningSeverities((review as Config).code_scanning_severities);
  });
  attempt("autonomy (level, ceiling, park classes)", () => {
    const layered = {
      values: config,
      layers: [{ name: "repository" as const, source: path, values: config }],
      repositoryPath: path,
      hasRepository: true,
    };
    resolveAutonomy(layered, {});
    parkClasses(layered, {});
  });
  attempt("adr", () => adrConfig(path));
  attempt("decide, explain (sheets)", () => sheetRepositories(config, root));
  attempt("changelog", () => changelogValidation(config, root));
  attempt("resolve-conflicts", () => {
    parseObligations(config.resolve_conflicts);
    const section = isRecord(config.resolve_conflicts)
      ? config.resolve_conflicts
      : {};
    readMigrationGroups(
      section.sequenced_migrations,
      "resolve_conflicts.sequenced_migrations",
      (reason) => {
        throw new ExitError(2, reason);
      },
    );
  });
  attempt("code-stats", () => parseCodeStatsConfig(config.code_stats));
  attempt("do-item (review gates)", () =>
    parseGates(isRecord(config.do_item) ? config.do_item : {}),
  );
  const rules = checkRules(config);
  if (!rules.ok) refuse("every skill (rule matcher)", rules.failure.reason);
  const gc = parseDeclaration(config.gc, root);
  if (!gc.ok) refuse("gc", gc.failure.reason);
  findings.push(...dispatchFindings(config, refuse, schema));
  attempt("docs", () => parseDocsSettings(config.docs, root));
  attempt("design-brief-builder (handback)", () => {
    const handback = at(config, "design_brief.handback");
    if (handback !== undefined && !validSettings(handback))
      throw new ExitError(2, settingsRequirement);
  });
  const batchSizes = batchSizesOf(config);
  if (batchSizes !== null && sizePointsFindings(config).length === 0)
    attempt("work-batch", () => parseWorkBatchSection(config, batchSizes));
  attempt("review (lenses)", () => {
    findings.push(...lensFindings(config, root));
  });
  attempt("reflect", () => {
    const reflection = parseReflection(config.reflection, root);
    const journal = reflection.journal ?? null;
    if (journal !== null) journalPath(journal, root);
  });
  return findings;
}
