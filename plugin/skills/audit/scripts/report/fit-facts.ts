/**
 * Partition `config-fit.ts` findings, facts, and declined findings for both
 * report projections so a historical audit (or one whose live branch tip could
 * not be verified) carries observation-time context on every host-derived item
 * instead of presenting current live host state as unqualified audit facts.
 */
import type { AuditRecord } from "../lib/record.ts";
import { LABEL } from "./labels.ts";
import type { Fit, FitFinding } from "./source.ts";

/** Clone-local integration-branch facts that can also be read offline. */
const LOCAL_TIP_FACT_KEYS = new Set([
  "integration_branch",
  "integration_branch_source",
  "behind_integration_branch",
]);

/** Facts read directly from the live repository host. */
const REMOTE_HOST_FACT_KEYS = new Set([
  "repository",
  "branch_protection",
  "branch_protection_error",
  "required_checks",
  "required_reviews",
  "stacked_open_pulls",
]);

/**
 * Facts from `config-fit.ts` that describe live repository-host settings or
 * the current integration branch rather than an older audited commit.
 */
const LIVE_FIT_FACT_KEYS = new Set([
  ...LOCAL_TIP_FACT_KEYS,
  ...REMOTE_HOST_FACT_KEYS,
]);

/** Findings read from clone-local integration-branch refs (also available offline). */
const LOCAL_TIP_FINDING_EXACT = new Set([
  "fact:behind-integration-branch",
  "contradiction:pull_requests.title_pattern",
  "unchecked:behind-integration-branch",
  "unchecked:repository.base_branch",
  "derivation:repository.base_branch",
]);

/** Findings derived from live repository-host, tracker, or current-tip state. */
const LIVE_HOST_FINDING_EXACT = new Set([
  ...LOCAL_TIP_FINDING_EXACT,
  "fact:no-required-checks",
  "fact:origin-head-differs",
  "contradiction:delete-branch-on-merge",
  "contradiction:pull_requests.stacking",
  "contradiction:review.reviewer",
  "contradiction:review.reviewer-unnamed",
  "suggestion:pull_requests.stacking",
  "suggestion:review.repo_slug",
  "suggestion:issue_tracker.team",
  "suggestion:gates.command:ci",
  "unchecked:gates.command:ci",
  "unchecked:merged-pulls",
  "unchecked:open-pulls",
  "unchecked:stacked-open-pulls",
  "unchecked:forge",
  "unchecked:pull_requests.labels",
  "derivation:issue_tracker",
  "info:issue_tracker.pool_scope",
]);

const LIVE_HOST_FINDING_PREFIXES = [
  "derivation:required-check:",
  "contradiction:review.bots:",
  "unchecked:review.bots:",
  "suggestion:review.bots:",
  "derivation:pull_requests.base_rules:",
  "unchecked:pull_requests.base_rules:",
  "derivation:pull_requests.labels:",
  "derivation:pull_requests.labels_from_issue:",
  "derivation:ci.hold_label:",
  "derivation:review.override_label:",
  "derivation:dispatch.labels",
  "unchecked:issue_tracker.",
  "derivation:issue_tracker.",
  "suggestion:issue_tracker.",
];

function isLiveHostFinding(id: string): boolean {
  return (
    LIVE_HOST_FINDING_EXACT.has(id) ||
    LIVE_HOST_FINDING_PREFIXES.some((prefix) => id.startsWith(prefix))
  );
}

/** Whether two commit hashes name the same commit (case-insensitive, prefix-safe). */
function sameCommit(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return (
    x === y ||
    (x.length >= 7 && y.length >= 7 && (x.startsWith(y) || y.startsWith(x)))
  );
}

type ObservationScope = "verified" | "historical" | "unverified";

/** Whether any recorded tip SHA, date, or behind-count proves `fit` postdates `record`. */
function isHistoricalObservation(fit: Fit, record: AuditRecord): boolean {
  const recordedCommits = [
    fit.observed_forge_commit,
    fit.observed_commit,
  ].filter((c): c is string => c !== undefined);
  if (recordedCommits.some((c) => !sameCommit(c, record.commit))) return true;
  if (fit.observed_at !== undefined && fit.observed_at > record.date)
    return true;
  return (
    fit.facts.behind_integration_branch !== undefined &&
    /^[1-9]\d*\s+commit/.test(fit.facts.behind_integration_branch)
  );
}

/** Determine whether live host observations apply to `record`, are historical, or have unverified tip provenance. */
function observationScope(
  fit: Fit,
  record: AuditRecord,
  hasLive: boolean,
  hasRemote: boolean,
): ObservationScope {
  if (isHistoricalObservation(fit, record)) return "historical";
  if (
    fit.observed_forge_commit === undefined &&
    (hasRemote || (fit.forge !== "offline" && hasLive))
  )
    return "unverified";
  return "verified";
}

export interface FitSectionView {
  /** Checkout/config findings shown under the standard severity headings. */
  findings: FitFinding[];
  /** Checkout/config facts shown under the standard Facts heading. */
  facts: [string, string][];
  /** Checkout/config declined findings shown under the standard Declined heading. */
  declined: Fit["declined"];
  /** Live host findings separated when observation provenance is historical or unverified. */
  liveFindings: FitFinding[];
  /** Live host facts separated when observation provenance is historical or unverified. */
  liveFacts: [string, string][];
  /** Live host declined findings separated when observation provenance is historical or unverified. */
  liveDeclined: Fit["declined"];
  /** Heading for the separated live-host section, or null when empty. */
  liveHeading: string | null;
  /** Plain-language provenance note for the live-host section, or null when empty. */
  liveIntro: string | null;
}

/** Explain when live host observations were captured relative to the audited commit. */
function liveObservationNote(
  fit: Fit,
  record: AuditRecord,
  scope: Exclude<ObservationScope, "verified">,
): string {
  const audited = record.commit.slice(0, 7);
  if (scope === "unverified")
    return (
      fit.observed_at
        ? LABEL.liveFactsIntroUnverified.replace("{date}", fit.observed_at)
        : LABEL.liveFactsIntroUnverifiedNoDate
    ).replace("{audited}", audited);
  const differentCommit = [fit.observed_forge_commit, fit.observed_commit].find(
    (c): c is string => c !== undefined && !sameCommit(c, record.commit),
  );
  if (fit.observed_at && differentCommit)
    return LABEL.liveFactsIntroDateCommit
      .replace("{date}", fit.observed_at)
      .replace("{commit}", differentCommit.slice(0, 7))
      .replace("{audited}", audited);
  if (fit.observed_at)
    return LABEL.liveFactsIntroDate
      .replace("{date}", fit.observed_at)
      .replace("{audited}", audited);
  if (differentCommit)
    return LABEL.liveFactsIntroCommit
      .replace("{commit}", differentCommit.slice(0, 7))
      .replace("{audited}", audited);
  return LABEL.liveFactsIntroFallback.replace("{audited}", audited);
}

function partition<T>(
  items: readonly T[],
  match: (item: T) => boolean,
): [T[], T[]] {
  const rest: T[] = [];
  const matched: T[] = [];
  for (const item of items) (match(item) ? matched : rest).push(item);
  return [rest, matched];
}

/** Partition `fit` so historical or unverified-tip reports label every host-derived item separately. */
export function fitSectionView(fit: Fit, record: AuditRecord): FitSectionView {
  const allFacts = Object.entries(fit.facts);
  const [findings, liveFindings] = partition(fit.findings, (f) =>
    isLiveHostFinding(f.id),
  );
  const [facts, liveFacts] = partition(allFacts, ([k]) =>
    LIVE_FIT_FACT_KEYS.has(k),
  );
  const [declined, liveDeclined] = partition(fit.declined, (d) =>
    isLiveHostFinding(d.finding.id),
  );
  const hasLive =
    liveFindings.length > 0 || liveFacts.length > 0 || liveDeclined.length > 0;
  const hasRemote =
    liveFindings.some((f) => !LOCAL_TIP_FINDING_EXACT.has(f.id)) ||
    liveFacts.some(([k]) => REMOTE_HOST_FACT_KEYS.has(k)) ||
    liveDeclined.some((d) => !LOCAL_TIP_FINDING_EXACT.has(d.finding.id));
  const scope = observationScope(fit, record, hasLive, hasRemote);
  if (scope === "verified" || !hasLive)
    return {
      findings: fit.findings,
      facts: allFacts,
      declined: fit.declined,
      liveFindings: [],
      liveFacts: [],
      liveDeclined: [],
      liveHeading: null,
      liveIntro: null,
    };
  return {
    findings,
    facts,
    declined,
    liveFindings,
    liveFacts,
    liveDeclined,
    liveHeading:
      scope === "unverified"
        ? LABEL.liveHostUnverified
        : LABEL.liveHostHistorical,
    liveIntro: liveObservationNote(fit, record, scope),
  };
}
