import { parseFollowupSettings } from "../../../followup/scripts/lib/settings.ts";
import { parseDeclaration } from "../../../../gc/config.ts";
import { manualOpsLabel } from "../../../../shared/owed-steps.ts";
import {
  LOCAL_SECTION_KEYS,
  localSection,
} from "../../../do-item/scripts/lib/dispatch-section.ts";
import { parkClasses, resolveAutonomy } from "../../../../shared/autonomy.ts";
import { ExitError } from "../../../../shared/cli.ts";
import { isMapping as isRecord } from "../../../../shared/config-layers.ts";
import { parseReviewConfig } from "../../../../shared/consumer.ts";
import { swallow } from "../../../../shared/errors.ts";
import { checkRules } from "../../../../shared/rule-matcher.ts";
import { parseSpecsConfig } from "../../../../shared/spec/config.ts";
import { ADAPTERS } from "../../../../shared/spec/registry.ts";
import { parseTrackerLabels } from "../../../../shared/tracker-labels.ts";
import { adrConfig } from "../../../adr/scripts/locate.ts";
import {
  parseChangelogSection,
  resolve as resolveChangelog,
} from "../../../changelog/scripts/config.ts";
import { workingTree } from "../../../changelog/scripts/notes-dir.ts";
import { releasableVersion } from "../../../changelog/scripts/versions.ts";
import { parseCodeStatsConfig } from "../../../code-stats/scripts/lib/config.ts";
import { sheetRepositories } from "../../../decide/scripts/lib/overlay.ts";
import {
  settingsRequirement,
  validSettings,
} from "../../../design-brief-builder/scripts/contracts.ts";
import { parseDocsSettings } from "../../../docs/scripts/lib/settings.ts";
import { checkGitHubFacets } from "../../../do-item/scripts/lib/tracker/github/facets.ts";
import { checkJiraFacets } from "../../../do-item/scripts/lib/tracker/jira/facets.ts";
import { checkLinearFacets } from "../../../do-item/scripts/lib/tracker/linear-facets.ts";
import { parseRouting } from "../../../do-item/scripts/lib/routing.ts";
import { parseGates } from "../../../do-item/scripts/lib/gates.ts";
import { claimSettingsOf } from "../../../do-item/scripts/lib/claim-settings.ts";
import { preflightCommandOf } from "../../../do-item/scripts/lib/preflight.ts";
import {
  claimFromFindings,
  poolClaimFindings,
  servedClaimFindings,
} from "./claim-fit.ts";
import {
  facetsOf,
  parseTrackerConfig,
} from "../../../do-item/scripts/lib/tracker/config.ts";
import { checkFacetValue } from "../../../do-item/scripts/lib/tracker/facets/tracker.ts";
import { parsePostMerge } from "../../../do-item/scripts/lib/post-merge.ts";
import { parseWorkTypes } from "../../../do-item/scripts/lib/work-types.ts";
import { parsePrPolicy } from "../../../drive-pr/scripts/lib/pr-policy.ts";
import { parseCodeScanningSeverities } from "../../../resolve-review-comments/scripts/lib/code-scanning-severity.ts";
import { parseSeverityFormats } from "../../../drive-pr/scripts/lib/severity-formats.ts";
import { journalPath } from "../../../reflect/scripts/lib/context.ts";
import { checkLensConfig } from "../../../review/scripts/select-lenses.ts";
import { parseReflection } from "../../../reflect/scripts/lib/settings.ts";
import { parseObligations } from "../../../resolve-conflicts/scripts/lib/obligations.ts";
import { readMigrationGroups } from "../../../resolve-conflicts/scripts/lib/migration-config.ts";
import {
  parseWorkBatchSection,
  sizePointsMismatch,
} from "../../../work-batch/scripts/lib/policy.ts";
import { at, type Finding } from "./schema.ts";

type Config = Record<string, unknown>;

/**
 * The changelog section resolved against the audited repository as the
 * skill's commands resolve it: the changelog and its format, the version
 * source set or derived from the manifests, and, from version files, the one
 * version they all hold, checked as one the release can move in every file.
 */
export function changelogValidation(config: Config, root: string): void {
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
 * The `dispatch` section's findings: what the local helpers refuse, the
 * settings only the dispatcher reads, and a label prefix that cannot mark
 * pull requests owing steps.
 */
function dispatchFindings(
  config: Config,
  refuse: (skill: string, reason: string) => unknown,
): Finding[] {
  const findings: Finding[] = [];
  const dispatch = localSection(config);
  if (!dispatch.ok) {
    refuse("dispatch", dispatch.failure.reason);
    return findings;
  }
  const declared = isRecord(config.dispatch) ? config.dispatch : {};
  const dispatcherOnly = Object.keys(declared).filter(
    (key) => !LOCAL_SECTION_KEYS.includes(key),
  );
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
  findings.push(...dispatchFindings(config, refuse));
  attempt("docs", () => parseDocsSettings(config.docs, root));
  attempt("design-brief-builder (handback)", () => {
    const handback = at(config, "design_brief.handback");
    if (handback !== undefined && !validSettings(handback))
      throw new ExitError(2, settingsRequirement);
  });
  const batchSizes = batchSizesOf(config);
  if (batchSizes !== null && sizePointsFindings(config).length === 0)
    attempt("work-batch", () => parseWorkBatchSection(config, batchSizes));
  attempt("review (lenses)", () => checkLensConfig(root, config.review));
  attempt("reflect", () => {
    const reflection = parseReflection(config.reflection, root);
    const journal = reflection.journal ?? null;
    if (journal !== null) journalPath(journal, root);
  });
  return findings;
}
