/** The merge rules from the forge's default-branch configuration alone. */
import { isMapping } from "../../shared/config-layers.ts";
import { globProblem } from "../../shared/glob.ts";
import { isDistinctNameList } from "../../shared/guards.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import {
  type TrustedAuthor,
  trustedAutomationOf,
  trustedLogin,
} from "../../skills/drive-pr/scripts/lib/trusted-automation.ts";

export const MERGE_SIZES = ["xs", "small", "medium", "large", "xl"] as const;
type MergeSize = (typeof MERGE_SIZES)[number];
export type MergeMethod = "squash" | "merge" | "rebase";

export interface MergeIdentity {
  appId: number;
  installationId: number;
}

export interface MergeClass {
  name: string;
  commits: readonly string[];
  authors: readonly string[];
  paths: readonly string[];
  maxSize: MergeSize;
  maxChangedLines: number;
  refuseLabels: readonly string[];
  refusePaths: readonly string[];
  requiredChecks: readonly string[];
  reviewerCheck: string;
  method: MergeMethod;
}

/**
 * `merge` sends the merge through the App `identity` names; `shadow` runs
 * every admission check and records what it would do, sending nothing, so
 * its App is optional and only checked when named.
 */
export type MergeMode = "merge" | "shadow";

/** The mode of a policy that names none. */
export const DEFAULT_MERGE_MODE: MergeMode = "merge";

interface MergeRules {
  classes: readonly MergeClass[];
  reviewerApp: string;
  draftSkippingReviewers: readonly string[];
  trustedAutomation: readonly TrustedAuthor[];
  ciRequiredChecks: readonly string[];
  ciHoldLabel: string | null;
  changeAreasCatalog: string | null;
  protectedPaths: readonly string[];
}

type MergeAuthority =
  | { mode: "merge"; identity: MergeIdentity }
  | { mode: "shadow"; identity: MergeIdentity | null };

export type MergePolicy = MergeRules & MergeAuthority;

const FIELD = "pull_requests.merge";
const CLASS_KEYS = new Set([
  "name",
  "commits",
  "authors",
  "paths",
  "max_size",
  "max_changed_lines",
  "refuse_labels",
  "refuse_paths",
  "required_checks",
  "reviewer_check",
  "method",
]);
const POLICY_KEYS = new Set(["mode", "identity", "classes", "protected_paths"]);
const IDENTITY_KEYS = new Set(["app_id", "installation_id"]);
const APP_SLUG = /^[a-z0-9][a-z0-9-]*$/;
const LOGIN = /^[a-z0-9][a-z0-9-]*(?:\[bot\])?$/;
const COMMIT_SELECTOR = /^[a-z]+(?:\([^()\s][^()\r\n]*\))?$/;

type Parsed<T> = Outcome<T, "invalid-merge-policy">;

function invalid(field: string, reason: string): Parsed<never> {
  return failed("invalid-merge-policy", `${field} ${reason}`);
}

function unknownKey(
  record: Record<string, unknown>,
  known: ReadonlySet<string>,
): string | undefined {
  return Object.keys(record).find((key) => !known.has(key));
}

function name(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value !== "" &&
    value === value.trim() &&
    !/[\r\n\0\u2028\u2029]/.test(value)
  );
}

function names(value: unknown): value is string[] {
  return isDistinctNameList(value) && value.every(name);
}

function optionalList(
  value: unknown,
  accepts: (part: string) => boolean,
  empty = false,
): value is string[] | undefined {
  return (
    value === undefined ||
    (names(value) && (empty || value.length > 0) && value.every(accepts))
  );
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** A file path or glob rooted at the repository, with no escaping segments. */
export function repositoryRelative(path: string): boolean {
  return (
    path !== "" &&
    !/^[a-z]:/i.test(path) &&
    !/[\\\r\n\0\u2028\u2029]/.test(path) &&
    path
      .split("/")
      .every((part) => part !== "" && part !== "." && part !== "..")
  );
}

function glob(value: string): boolean {
  return repositoryRelative(value) && globProblem(value) === null;
}

function mergeIdentity(value: unknown): Parsed<MergeIdentity> {
  const field = `${FIELD}.identity`;
  if (!isMapping(value))
    return invalid(field, "must name the merge App installation");
  const unknown = unknownKey(value, IDENTITY_KEYS);
  if (unknown !== undefined)
    return invalid(`${field}.${unknown}`, "is not supported");
  if (!positiveInteger(value.app_id))
    return invalid(`${field}.app_id`, "must be a positive integer");
  if (!positiveInteger(value.installation_id))
    return invalid(`${field}.installation_id`, "must be a positive integer");
  return ok({ appId: value.app_id, installationId: value.installation_id });
}

/** The mode, and the App identity it requires: a shadow names one only to have it checked. */
function modeOf(given: unknown, identity: unknown): Parsed<MergeAuthority> {
  const mode = given ?? DEFAULT_MERGE_MODE;
  if (mode !== "merge" && mode !== "shadow")
    return invalid(`${FIELD}.mode`, "must be merge or shadow");
  if (mode === "shadow" && identity === undefined)
    return ok({ mode, identity: null });
  const parsed = mergeIdentity(identity);
  return parsed.ok ? ok({ mode, identity: parsed.value }) : parsed;
}

function mergeSize(value: unknown): value is MergeSize {
  return MERGE_SIZES.some((size) => size === value);
}

function checkSelectors(
  field: string,
  commits: unknown,
  authors: unknown,
  paths: unknown,
): Parsed<Pick<MergeClass, "commits" | "authors" | "paths">> {
  if (!optionalList(commits, (part) => COMMIT_SELECTOR.test(part)))
    return invalid(
      `${field}.commits`,
      "must list Conventional Commit types or type(scope) selectors",
    );
  if (!optionalList(authors, (part) => LOGIN.test(trustedLogin(part))))
    return invalid(
      `${field}.authors`,
      "must list GitHub logins, own or trusted-automation",
    );
  if (!optionalList(paths, glob))
    return invalid(
      `${field}.paths`,
      "must list repository-relative path globs",
    );
  return ok({
    commits: commits ?? [],
    authors: (authors ?? []).map(trustedLogin),
    paths: paths ?? [],
  });
}

function classLimits(
  field: string,
  value: Record<string, unknown>,
): Parsed<
  Pick<
    MergeClass,
    "maxSize" | "maxChangedLines" | "refuseLabels" | "refusePaths"
  >
> {
  const { max_size, max_changed_lines, refuse_labels, refuse_paths } = value;
  if (!mergeSize(max_size))
    return invalid(
      `${field}.max_size`,
      `must be one of ${MERGE_SIZES.join(", ")}`,
    );
  if (!positiveInteger(max_changed_lines))
    return invalid(`${field}.max_changed_lines`, "must be a positive integer");
  if (!optionalList(refuse_labels, () => true, true))
    return invalid(`${field}.refuse_labels`, "must list label names");
  if (!optionalList(refuse_paths, glob, true))
    return invalid(
      `${field}.refuse_paths`,
      "must list repository-relative path globs",
    );
  return ok({
    maxSize: max_size,
    maxChangedLines: max_changed_lines,
    refuseLabels: refuse_labels ?? [],
    refusePaths: refuse_paths ?? [],
  });
}

function classOf(value: unknown, index: number): Parsed<MergeClass> {
  const field = `${FIELD}.classes[${index}]`;
  if (!isMapping(value)) return invalid(field, "must be a mapping");
  const unknown = unknownKey(value, CLASS_KEYS);
  if (unknown !== undefined)
    return invalid(`${field}.${unknown}`, "is not supported");
  const selectors = checkSelectors(
    field,
    value.commits,
    value.authors,
    value.paths,
  );
  if (!selectors.ok) return selectors;
  if (!name(value.name))
    return invalid(`${field}.name`, "must be a nonempty name");
  const limits = classLimits(field, value);
  if (!limits.ok) return limits;
  const { required_checks, reviewer_check } = value;
  const method = value.method === undefined ? "squash" : value.method;
  if (!names(required_checks) || required_checks.length === 0)
    return invalid(
      `${field}.required_checks`,
      "must list the required check names",
    );
  if (!name(reviewer_check))
    return invalid(`${field}.reviewer_check`, "must name the reviewer's check");
  if (method !== "squash" && method !== "merge" && method !== "rebase")
    return invalid(`${field}.method`, "must be squash, merge or rebase");
  return ok({
    name: value.name,
    ...selectors.value,
    ...limits.value,
    requiredChecks: required_checks,
    reviewerCheck: reviewer_check,
    method,
  });
}

function classesOf(value: unknown): Parsed<MergeClass[]> {
  const field = `${FIELD}.classes`;
  if (!Array.isArray(value) || value.length === 0)
    return invalid(field, "must be a nonempty list");
  const classes: MergeClass[] = [];
  const seen = new Set<string>();
  for (const [index, given] of value.entries()) {
    const parsed = classOf(given, index);
    if (!parsed.ok) return parsed;
    const name = parsed.value.name.toLowerCase();
    if (seen.has(name))
      return invalid(
        `${field}[${index}].name`,
        "duplicates another class name",
      );
    seen.add(name);
    classes.push(parsed.value);
  }
  return ok(classes);
}

type ProtectionSettings = Pick<
  MergeRules,
  | "reviewerApp"
  | "draftSkippingReviewers"
  | "trustedAutomation"
  | "ciRequiredChecks"
  | "ciHoldLabel"
  | "changeAreasCatalog"
>;

function appSlug(value: unknown): value is string {
  return typeof value === "string" && APP_SLUG.test(value);
}

function ciProtection(
  ci: unknown,
): Parsed<Pick<MergeRules, "ciRequiredChecks" | "ciHoldLabel">> {
  if (ci == null) return ok({ ciRequiredChecks: [], ciHoldLabel: null });
  if (!isMapping(ci)) return invalid("ci", "must be a mapping");
  const checks = ci.required_checks ?? [];
  if (!names(checks))
    return invalid("ci.required_checks", "must list distinct check names");
  const hold = ci.hold_label ?? null;
  if (hold !== null && !name(hold))
    return invalid("ci.hold_label", "must name a label");
  return ok({ ciRequiredChecks: checks, ciHoldLabel: hold });
}

function catalogOf(drive: unknown): Parsed<string | null> {
  if (drive == null) return ok(null);
  if (!isMapping(drive)) return invalid("drive", "must be a mapping");
  const catalog = drive.change_areas_catalog;
  const field = "drive.change_areas_catalog";
  if (catalog == null) return ok(null);
  if (!name(catalog)) return invalid(field, "must name the catalog file");
  const path = catalog.replace(/^(\.\/)+/, "");
  return repositoryRelative(path)
    ? ok(path)
    : invalid(field, "must name a repository-relative path");
}

function protectionSettings(
  values: Record<string, unknown>,
): Parsed<ProtectionSettings> {
  const { review, ci, drive } = values;
  if (!isMapping(review) || !appSlug(review.reviewer_app))
    return invalid(
      "review.reviewer_app",
      "must name the GitHub App that reviewed a delegated merge",
    );
  const skippers = review.draft_skipping_reviewers ?? [];
  if (!names(skippers) || !skippers.every(appSlug))
    return invalid(
      "review.draft_skipping_reviewers",
      "must list distinct GitHub App slugs",
    );
  const checks = ciProtection(ci);
  if (!checks.ok) return checks;
  const catalog = catalogOf(drive);
  if (!catalog.ok) return catalog;
  const trusted = trustedAutomationOf(values);
  if (!trusted.ok)
    return failed("invalid-merge-policy", trusted.failure.reason);
  return ok({
    reviewerApp: review.reviewer_app,
    draftSkippingReviewers: skippers,
    trustedAutomation: trusted.value,
    ...checks.value,
    changeAreasCatalog: catalog.value,
  });
}

/** `values` are parsed from the forge's default-branch snapshot, without other layers. */
export function parseMergePolicy(
  values: Record<string, unknown>,
): Parsed<MergePolicy | null> {
  const pulls = values.pull_requests;
  if (pulls == null) return ok(null);
  if (!isMapping(pulls)) return invalid("pull_requests", "must be a mapping");
  const merge = pulls.merge;
  if (merge === undefined) return ok(null);
  if (!isMapping(merge)) return invalid(FIELD, "must be a mapping");
  const unknown = unknownKey(merge, POLICY_KEYS);
  if (unknown !== undefined)
    return invalid(`${FIELD}.${unknown}`, "is not supported");
  const mode = modeOf(merge.mode, merge.identity);
  if (!mode.ok) return mode;
  const classes = classesOf(merge.classes);
  if (!classes.ok) return classes;
  if (!optionalList(merge.protected_paths, glob, true))
    return invalid(
      `${FIELD}.protected_paths`,
      "must list repository-relative path globs",
    );
  const protection = protectionSettings(values);
  if (!protection.ok) return protection;
  return ok({
    ...mode.value,
    classes: classes.value,
    protectedPaths: merge.protected_paths ?? [],
    ...protection.value,
  });
}
