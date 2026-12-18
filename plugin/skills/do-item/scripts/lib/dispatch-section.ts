/**
 * The part of a repository's `dispatch` section that local mode reads: who
 * picks up work and from which states, the follow-up command, the pull
 * request state labels (`labels`), and the adoption rule with the bots
 * `pull_requests.trusted_automation` names. Every other key of the section
 * belongs to the dispatcher, which checks it; this reader leaves such keys
 * alone, so a section written for a dispatcher reads here too.
 */
import {
  isMapping,
  parseConfigText,
} from "../../../../shared/config-layers.ts";
import { optionalDuration } from "../../../../shared/duration.ts";
import { failed, ok, type Outcome } from "../../../../shared/outcome.ts";
import { parseLabelConfig } from "../../../../shared/pr-labels/config.ts";
import type { LabelConfig } from "../../../../shared/pr-labels/projection.ts";
import { unknownKeys } from "../../../../shared/unknown-keys.ts";
import { trustedAutomationOf } from "../../../drive-pr/scripts/lib/trusted-automation.ts";
import { parseTrackerConfig, type TrackerConfig } from "./tracker/config.ts";
import { CANONICAL_STATES } from "./tracker/port.ts";

/** The states a repository's pickups start from when its section names none. */
export const DEFAULT_DISPATCH_STATES = ["todo"];

/** The states whose unassigned items a served queue offers as pickups. */
export const SERVED_OPEN_STATES = ["triage", "backlog", "todo"] as const;

/** The keys of the `dispatch` section local mode reads; every other key belongs to the dispatcher. */
export const LOCAL_SECTION_KEYS = [
  "identity",
  "states",
  "followup_command",
  "labels",
  "adopt",
];

const ADOPT_KEYS = ["enabled", "authors", "within", "trusted_automation"];
/** `adopt.within`'s default: a week. */
const DEFAULT_ADOPT_WITHIN_MS = 168 * 3_600_000;

/** `dispatch.adopt`: which open pull requests with no drive ledger are driven as if labelled `drive`. */
export interface LocalAdoptRule {
  enabled: boolean;
  /** The authors it adopts; `null` for the login the dispatcher reads the forge as. */
  authors: string[] | null;
  /** How recently a pull request must have been updated. */
  withinMs: number;
  /** The bots `pull_requests.trusted_automation` names, case folded; absent for none. */
  trusted?: string[];
  /** Listed bots need a manual drive or rearm, even when named in `authors`. */
  excludeTrusted?: true;
}

/** What local mode reads of the `dispatch` section. */
export interface LocalSection {
  /** The factory identity: whose assigned items are pickups; `null` = none. */
  identity: string | null;
  /** The canonical states that mean "ready to pick up". */
  states: string[];
  /** The command a follow-up runs; `null` = no follow-ups. */
  followupCommand: string | null;
  labels: LabelConfig;
  adopt: LocalAdoptRule;
}

/** `pull_requests.branch_name`'s default, the branch form of an item. */
const BRANCH_PATTERN = "{key_lower}-{slug}";

/** The repository's `pull_requests.branch_name`, from the same configuration as its section. */
export function branchPattern(values: Record<string, unknown>): string {
  const prs = values.pull_requests;
  const pattern =
    typeof prs === "object" && prs !== null
      ? (prs as Record<string, unknown>).branch_name
      : undefined;
  return typeof pattern === "string" && pattern !== ""
    ? pattern
    : BRANCH_PATTERN;
}

/**
 * The tracker configuration of a repository's configuration `values`: GitHub
 * Issues with no repository named are the forge repository `slug`'s own.
 * The tick and `jig send` both derive their tracker here, from the default
 * branch's values.
 */
export function trackerConfigOf(
  values: Record<string, unknown>,
  slug: string,
): TrackerConfig {
  const parsed = parseTrackerConfig(values);
  return parsed.adapter === "github" && parsed.github.repository === null
    ? { ...parsed, github: { ...parsed.github, repository: slug } }
    : parsed;
}

/** A value of the section, or why it does not validate. */
export type Checked<T> = Outcome<T, "invalid">;

export function invalid(reason: string): Checked<never> {
  return failed("invalid", reason);
}

export function text(value: unknown, field: string): Checked<string | null> {
  if (value === undefined || value === null) return ok(null);
  if (typeof value !== "string" || value.trim() === "")
    return invalid(`dispatch.${field} must be a nonempty string`);
  return ok(value.trim());
}

export function states(
  value: unknown,
  tracker: Pick<TrackerConfig, "states">,
  field = "states",
): Checked<string[]> {
  if (value === undefined || value === null) return ok(DEFAULT_DISPATCH_STATES);
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((s) => !(CANONICAL_STATES as readonly unknown[]).includes(s))
  )
    return invalid(
      `dispatch.${field} must be a nonempty list of canonical states (${CANONICAL_STATES.join(", ")})`,
    );
  if (new Set(value).size !== value.length)
    return invalid(`dispatch.${field} lists a state twice`);
  // `do-item`'s claim moves an item there: a claimed item is never a pickup.
  if (value.includes("in_progress"))
    return invalid(
      `dispatch.${field} cannot list in_progress, the state do-item's claim moves an item to`,
    );
  // An item there has a pull request open: it is claimed work, never a pickup.
  if (value.includes("pr_open"))
    return invalid(
      `dispatch.${field} cannot list pr_open, the state of an item whose pull request is open`,
    );
  // Only the drive-ledger projection or a person moves an item out of it.
  if (value.includes("blocked"))
    return invalid(
      `dispatch.${field} cannot list blocked, the state of an item whose drive stopped on parked work`,
    );
  const prOpen = tracker.states.pr_open?.trim().toLowerCase();
  const alias =
    prOpen === undefined
      ? undefined
      : (value as string[]).find(
          (state) =>
            tracker.states[state as keyof TrackerConfig["states"]]
              ?.trim()
              .toLowerCase() === prOpen,
        );
  if (alias !== undefined)
    return invalid(
      `dispatch.${field} cannot list ${alias}, which shares the '${tracker.states.pr_open}' state name with pr_open; items there have a pull request open and are never pickups`,
    );
  return ok(value as string[]);
}

/** `dispatch.labels`, checked as every writer of the state labels checks it. */
function labels(value: unknown): Checked<LabelConfig> {
  return parseLabelConfig(value);
}

/** `dispatch.adopt.authors`: a nonempty list of logins; `null` (the dispatcher's own login) when absent. */
function authors(value: unknown): Checked<string[] | null> {
  if (value === undefined || value === null) return ok(null);
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.some((a) => typeof a !== "string" || a.trim() === "" || /\s/.test(a))
  )
    return invalid(
      "dispatch.adopt.authors must be a nonempty list of forge logins, each without spaces",
    );
  return ok(value as string[]);
}

/** `dispatch.adopt`: off unless `enabled`. */
function adoptRule(value: unknown): Checked<LocalAdoptRule> {
  const off: LocalAdoptRule = {
    enabled: false,
    authors: null,
    withinMs: DEFAULT_ADOPT_WITHIN_MS,
  };
  if (value === undefined || value === null) return ok(off);
  if (!isMapping(value)) return invalid("dispatch.adopt must be a mapping");
  const raw = value as Record<string, unknown>;
  const refused = unknownKeys("dispatch.adopt", raw, ADOPT_KEYS);
  if (refused !== null) return refused;
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean")
    return invalid("dispatch.adopt.enabled must be true or false");
  if (
    raw.trusted_automation !== undefined &&
    typeof raw.trusted_automation !== "boolean"
  )
    return invalid("dispatch.adopt.trusted_automation must be true or false");
  const logins = authors(raw.authors);
  if (!logins.ok) return logins;
  const withinMs = optionalDuration(
    raw.within,
    "dispatch.adopt.within",
    DEFAULT_ADOPT_WITHIN_MS,
  );
  if (!withinMs.ok) return withinMs;
  return ok({
    enabled: raw.enabled === true,
    authors: logins.value,
    withinMs: withinMs.value,
    ...(raw.trusted_automation === false ? { excludeTrusted: true } : {}),
  });
}

/** `dispatch.labels` and `dispatch.adopt`, and what the adoption rule needs of the labels. */
export function labelsAndAdopt(
  section: Record<string, unknown>,
): Checked<Pick<LocalSection, "labels" | "adopt">> {
  const labelConfig = labels(section.labels);
  if (!labelConfig.ok) return labelConfig;
  const adopt = adoptRule(section.adopt);
  if (!adopt.ok) return adopt;
  if (adopt.value.enabled && !labelConfig.value.enabled)
    return invalid(
      "dispatch.adopt needs dispatch.labels.enabled: the rule never adopts a pull request carrying the hold label, which is read only with the labels on",
    );
  if (adopt.value.enabled && labelConfig.value.onlyLabeled)
    return invalid(
      "dispatch.adopt needs dispatch.labels.only_labeled off: under only_labeled a pull request with no label of the set is never read, so none could be adopted",
    );
  return ok({ labels: labelConfig.value, adopt: adopt.value });
}

/** Who picks up work, from which states, and the follow-up's command. */
export function pickup(
  section: Record<string, unknown>,
  tracker: Pick<TrackerConfig, "states">,
): Checked<Pick<LocalSection, "identity" | "states" | "followupCommand">> {
  const identity = text(section.identity, "identity");
  if (!identity.ok) return identity;
  const pickupStates = states(section.states, tracker);
  if (!pickupStates.ok) return pickupStates;
  const followupCommand = text(section.followup_command, "followup_command");
  if (!followupCommand.ok) return followupCommand;
  return ok({
    identity: identity.value,
    states: pickupStates.value,
    followupCommand: followupCommand.value,
  });
}

export function trackerOf(
  values: Record<string, unknown>,
): Checked<TrackerConfig> {
  try {
    return ok(parseTrackerConfig(values));
  } catch (error) {
    return invalid(error instanceof Error ? error.message : String(error));
  }
}

/**
 * The adoption rule with the bots `pull_requests.trusted_automation` names.
 * Without the opt-out, an unreadable list names none and the board reports
 * why on the bots' cards. With the opt-out, the dispatcher must know which
 * bots to exclude before it can start their drives.
 */
export function withTrusted(
  adopt: LocalAdoptRule,
  values: Record<string, unknown>,
): Checked<LocalAdoptRule> {
  const list = trustedAutomationOf(values);
  if (!list.ok)
    return adopt.excludeTrusted === true
      ? invalid(list.failure.reason)
      : ok(adopt);
  if (list.value.length === 0) return ok(adopt);
  return ok({ ...adopt, trusted: list.value.map((e) => e.login) });
}

/** The local part of the `dispatch` section of parsed configuration values, with defaults; `invalid`, its reason naming the setting, for the first value that does not validate. */
export function localSection(
  values: Record<string, unknown>,
): Checked<LocalSection> {
  const raw = values.dispatch;
  if (raw !== undefined && raw !== null && !isMapping(raw))
    return invalid("dispatch must be a mapping");
  const section = (raw ?? {}) as Record<string, unknown>;
  const rules = labelsAndAdopt(section);
  if (!rules.ok) return rules;
  const adopt = withTrusted(rules.value.adopt, values);
  if (!adopt.ok) return adopt;
  const tracker = trackerOf(values);
  if (!tracker.ok) return tracker;
  const picked = pickup(section, tracker.value);
  if (!picked.ok) return picked;
  return ok({
    ...picked.value,
    labels: rules.value.labels,
    adopt: adopt.value,
  });
}

/**
 * The configuration file's values and the section `read` makes of them. A
 * file that does not parse as configuration is `unreadable`, with the
 * parser's message as the reason; a section that does not validate is
 * `invalid`.
 */
export function readSectionWith<T>(
  file: string | null,
  where: string,
  read: (values: Record<string, unknown>) => Checked<T>,
): Outcome<
  { values: Record<string, unknown>; section: T },
  "unreadable" | "invalid"
> {
  let values: Record<string, unknown>;
  try {
    values = file === null ? {} : parseConfigText(file, where);
  } catch (error) {
    return failed(
      "unreadable",
      error instanceof Error ? error.message : String(error),
      error,
    );
  }
  const section = read(values);
  return section.ok ? ok({ values, section: section.value }) : section;
}

/** The configuration file's values, and the local part of its `dispatch` section. */
export function readLocalSection(file: string | null, where: string) {
  return readSectionWith(file, where, localSection);
}
