/** The guards a review candidate could miss, one name per guard the model can drop. */
export const FAULTS = [
  // The hub's answer to a read.
  "read-ignores-scope",
  "read-ignores-grant",
  "serve-changed-inventory",
  "serve-expired",
  "serve-any-offset",
  "serve-over-limit",
  "sort-numerically",
  // The dispatcher's pages.
  "accept-truncated-page",
  "drop-summaries",
  "trust-empty-threads",
  "keep-old-pages",
  "reuse-spent-attempt",
  // The next launch.
  "handoff-skips-recheck",
  "skip-next-page-guard",
  "continue-failed-round",
  "restart-with-open-launch",
  "inherit-attempt",
  // The worker's proposal.
  "accept-truncated-reply",
  "accept-closed-attempt",
  "count-replay-twice",
  "accept-conflicting-retry",
  "accept-invalid-frame",
  "accept-stale-proposal",
  "accept-partial-page",
  "allow-unassigned-reply",
  // Completion, the required review and writes.
  "accept-partial-walk",
  "ignore-open-launch",
  "ignore-scope",
  "ignore-grant",
  "ignore-authority",
  "ignore-head",
  "ignore-base",
  "ignore-policy",
  "ignore-evidence",
  "write-skips-recheck",
  "write-to-summary",
  "accept-partial-result",
  "result-ignores-head",
  "result-ignores-base",
  "result-ignores-policy",
  "result-ignores-profile",
  "coverage-satisfies-review",
] as const;

export type Fault = (typeof FAULTS)[number];
