/**
 * The GitHub adapter's settings, `issue_tracker.github` in
 * `.config/jig.yaml`; every field is optional:
 *
 *   github:
 *     repository: owner/name   # default: the git remote's repository
 *     states_from: labels      # or `project`, a board's Status field
 *     project: https://github.com/orgs/owner/projects/1
 *     status_field: Status
 *     priority_labels: { urgent: …, high: …, medium: …, low: … }   # each a label or a list, the first written
 */

import { isRecord } from "../../guards.ts";
import {
  GITHUB_OWNER_SOURCE,
  isGithubRepositorySlug,
} from "../../forge-logins.ts";
import { TrackerConfigError } from "../config-error.ts";
import { PRIORITY_NAMES, type PriorityName } from "../facets/values.ts";
import {
  nameList,
  nonEmpty,
  refuseSharedNames,
  settingsSection,
} from "../settings-fields.ts";

export { PRIORITY_NAMES, type PriorityName };

/** Where the GitHub adapter keeps an open issue's workflow state. */
export const GITHUB_STATE_SOURCES = ["labels", "project"] as const;
export type GitHubStateSource = (typeof GITHUB_STATE_SOURCES)[number];
export const DEFAULT_STATES_FROM: GitHubStateSource = "labels";

/** The board field that holds the state when none is named. */
export const DEFAULT_STATUS_FIELD = "Status";

/** A GitHub Projects board, as its web address names it. */
export interface GitHubProject {
  url: string;
  ownerType: "organization" | "user";
  owner: string;
  number: number;
}

export interface GitHubSettings {
  /** `owner/name`; `null` = the repository the git remote (`repository.remote`, else `origin`) points to. */
  repository: string | null;
  statesFrom: GitHubStateSource;
  /** Required when `statesFrom` is `project`. */
  project: GitHubProject | null;
  /** The board's single-select field that holds the state. */
  statusField: string;
  /** The labels that carry each priority: every one is read as it, the first is written. */
  priorityLabels: Record<PriorityName, string[]>;
  /** `priority_labels` is set, so the repository keeps priority in labels. */
  priorityLabelsDeclared: boolean;
}

const FIELDS = [
  "repository",
  "states_from",
  "project",
  "status_field",
  "priority_labels",
];
/** A board's web address; an organization's board names no managed user's short code. */
const PROJECT_URL = new RegExp(
  String.raw`^https://github\.com/(orgs|users)/(${GITHUB_OWNER_SOURCE})/projects/([1-9]\d*)/?$`,
);

const field = (name: string) => `issue_tracker.github.${name}`;

/** A priority label's default: `priority: urgent` and so on. */
function defaultPriorityLabel(name: PriorityName): string {
  return `priority: ${name}`;
}

function sectionOf(raw: unknown): Record<string, unknown> {
  return settingsSection(raw, "github", FIELDS);
}

function repositoryOf(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || !isGithubRepositorySlug(v))
    throw new TrackerConfigError(
      field("repository"),
      `${field("repository")} must be owner/name (got ${JSON.stringify(v)})`,
    );
  return v;
}

function statesFromOf(v: unknown): GitHubStateSource {
  const value = v ?? DEFAULT_STATES_FROM;
  if (!(GITHUB_STATE_SOURCES as readonly unknown[]).includes(value))
    throw new TrackerConfigError(
      field("states_from"),
      `${field("states_from")} must be one of ${GITHUB_STATE_SOURCES.join(", ")} (got ${JSON.stringify(value)})`,
    );
  return value as GitHubStateSource;
}

function projectOf(v: unknown): GitHubProject | null {
  if (v === undefined || v === null) return null;
  const url = nonEmpty(v, field("project"));
  const m = PROJECT_URL.exec(url);
  if (m === null || (m[1] === "orgs" && (m[2] as string).includes("_")))
    throw new TrackerConfigError(
      field("project"),
      `${field("project")} must be a board's web address, https://github.com/orgs/<org>/projects/<n> or https://github.com/users/<user>/projects/<n> (got ${JSON.stringify(url)})`,
    );
  return {
    url,
    ownerType: m[1] === "orgs" ? "organization" : "user",
    owner: m[2] as string,
    number: Number(m[3]),
  };
}

/** The configured priority labels over the defaults; every label must differ. */
function priorityLabelsOf(v: unknown): Record<PriorityName, string[]> {
  const labels = Object.fromEntries(
    PRIORITY_NAMES.map((p) => [p, [defaultPriorityLabel(p)]]),
  ) as Record<PriorityName, string[]>;
  if (v !== undefined && v !== null && !isRecord(v))
    throw new TrackerConfigError(
      field("priority_labels"),
      `${field("priority_labels")} must be a mapping`,
    );
  for (const [key, name] of Object.entries(v ?? {})) {
    const at = `${field("priority_labels")}.${key}`;
    if (!(PRIORITY_NAMES as readonly string[]).includes(key))
      throw new TrackerConfigError(
        at,
        `${at} is not a priority (${PRIORITY_NAMES.join(", ")})`,
      );
    labels[key as PriorityName] = nameList(name, at, "label");
  }
  refuseSharedNames(
    field("priority_labels"),
    PRIORITY_NAMES.map((p) => [p, labels[p]] as const),
    "label",
    new Set(Object.keys(v ?? {})),
  );
  return labels;
}

/** Validate `issue_tracker.github`. */
export function parseGitHubSettings(raw: unknown): GitHubSettings {
  const section = sectionOf(raw);
  const statesFrom = statesFromOf(section.states_from);
  const project = projectOf(section.project);
  if (statesFrom === "project" && project === null)
    throw new TrackerConfigError(
      field("states_from"),
      `${field("states_from")} is project, so ${field("project")} must name the board`,
    );
  return {
    repository: repositoryOf(section.repository),
    statesFrom,
    project,
    statusField:
      section.status_field === undefined
        ? DEFAULT_STATUS_FIELD
        : nonEmpty(section.status_field, field("status_field")),
    priorityLabels: priorityLabelsOf(section.priority_labels),
    priorityLabelsDeclared:
      section.priority_labels !== undefined && section.priority_labels !== null,
  };
}
