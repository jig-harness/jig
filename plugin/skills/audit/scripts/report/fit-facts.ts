/**
 * Partition `fit.facts` for both report projections so a historical audit
 * labels live repository-host facts separately with their observation time
 * instead of showing them unqualified beside an older commit.
 */
import type { AuditRecord } from "../lib/record.ts";
import { LABEL } from "./labels.ts";
import type { Fit } from "./source.ts";

/**
 * Facts from `config-fit.ts` that describe live repository-host settings or
 * the current integration branch rather than an older audited commit.
 */
const LIVE_FIT_FACT_KEYS = new Set([
  "repository",
  "integration_branch",
  "integration_branch_source",
  "branch_protection",
  "branch_protection_error",
  "required_checks",
  "required_reviews",
  "stacked_open_pulls",
  "behind_integration_branch",
]);

/** Whether two commit hashes name the same commit (case-insensitive, prefix-safe). */
function sameCommit(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return (
    x === y ||
    (x.length >= 7 && y.length >= 7 && (x.startsWith(y) || y.startsWith(x)))
  );
}

/** Whether `fit` was observed for a different commit or later date than `record`. */
function isHistoricalFit(fit: Fit, record: AuditRecord): boolean {
  if (
    fit.observed_commit !== undefined &&
    !sameCommit(fit.observed_commit, record.commit)
  )
    return true;
  if (fit.observed_at !== undefined && fit.observed_at > record.date)
    return true;
  return (
    fit.facts.behind_integration_branch !== undefined &&
    /^[1-9]\d*\s+commit/.test(fit.facts.behind_integration_branch)
  );
}

export interface FitFactsView {
  /** Facts shown under the standard Facts heading. */
  facts: [string, string][];
  /** Live host / current-tip facts separated in a historical report. */
  live: [string, string][];
  /** Plain-language note explaining when the live host facts were observed. */
  liveIntro: string | null;
}

/** Explain when live host facts were observed relative to the audited commit. */
function liveFactsNote(fit: Fit, record: AuditRecord): string {
  const audited = record.commit.slice(0, 7);
  if (fit.observed_at && fit.observed_commit)
    return LABEL.liveFactsIntroDateCommit
      .replace("{date}", fit.observed_at)
      .replace("{commit}", fit.observed_commit.slice(0, 7))
      .replace("{audited}", audited);
  if (fit.observed_at)
    return LABEL.liveFactsIntroDate
      .replace("{date}", fit.observed_at)
      .replace("{audited}", audited);
  if (fit.observed_commit)
    return LABEL.liveFactsIntroCommit
      .replace("{commit}", fit.observed_commit.slice(0, 7))
      .replace("{audited}", audited);
  return LABEL.liveFactsIntroFallback.replace("{audited}", audited);
}

/** Partition `fit.facts` so historical reports label live host facts separately. */
export function fitFactsView(fit: Fit, record: AuditRecord): FitFactsView {
  const entries = Object.entries(fit.facts);
  if (!isHistoricalFit(fit, record))
    return { facts: entries, live: [], liveIntro: null };
  const facts: [string, string][] = [];
  const live: [string, string][] = [];
  for (const entry of entries) {
    if (LIVE_FIT_FACT_KEYS.has(entry[0])) live.push(entry);
    else facts.push(entry);
  }
  return {
    facts,
    live,
    liveIntro: live.length > 0 ? liveFactsNote(fit, record) : null,
  };
}
