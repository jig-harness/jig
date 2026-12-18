/** Check the recorded review cases: each one's replay, and the conditions they show between them. */
import { loadReviewCases, runReviewCase } from "./review-cases.ts";
import { REVIEW_CONDITIONS } from "./review-conditions.ts";
import { timed, type Timing } from "./timing.ts";

export function reviewProblems(dir: string, timings?: Timing[]): string[] {
  const found: string[] = [];
  const missing = new Set(Object.keys(REVIEW_CONDITIONS));
  for (const [id, { case: c, problems }] of loadReviewCases(dir)) {
    const failures =
      c && problems.length === 0
        ? timed(`review/${id}`, timings, () => runReviewCase(c))
        : problems;
    found.push(...failures.map((failure) => `review case ${id}: ${failure}`));
    if (!c || failures.length > 0) continue;
    for (const name of missing)
      if (REVIEW_CONDITIONS[name]?.(c)) missing.delete(name);
  }
  return [
    ...found,
    ...[...missing].map((name) => `no passing review case shows: ${name}`),
  ];
}
