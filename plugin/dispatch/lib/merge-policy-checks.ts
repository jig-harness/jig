import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { parseMs } from "../../shared/time.ts";
import type { HeadCheck } from "../../skills/drive-pr/scripts/lib/merge-ready.ts";
import type { MergeClass, MergePolicy } from "./merge-policy-config.ts";

/** Use one ordering per check source so ambiguous orders retain possible blockers. */
function startedAfter(newer: HeadCheck, earlier: HeadCheck): boolean {
  const start = parseMs(newer.startedAt ?? "");
  const oldStart = parseMs(earlier.startedAt ?? "");
  if (!Number.isFinite(start) || !Number.isFinite(oldStart)) return false;
  return start !== oldStart
    ? start > oldStart
    : parseMs(newer.completedAt ?? "") > parseMs(earlier.completedAt ?? "");
}

function latest(checks: readonly HeadCheck[]): HeadCheck[] {
  const grouped = new Map<string, HeadCheck[]>();
  for (const check of checks) {
    const key = JSON.stringify([check.name, check.app]);
    const group = grouped.get(key) ?? [];
    group.push(check);
    grouped.set(key, group);
  }
  return [...grouped.values()].flatMap((group) => {
    const byId = group.every((check) => check.id != null);
    // App check IDs order retries even when their reported start times disagree.
    if (!byId && group[0]?.app !== null) return group;
    return group.filter(
      (check) =>
        !group.some((other) =>
          byId ? (other.id ?? 0) > (check.id ?? 0) : startedAfter(other, check),
        ),
    );
  });
}

function passed(checks: readonly HeadCheck[]): boolean {
  return (
    checks.length > 0 && checks.every((check) => check.state === "success")
  );
}

/** Every policy check, required forge check, and app review must pass on the certified head. */
export function mergeChecks(
  policy: MergePolicy,
  selected: MergeClass,
  checks: readonly HeadCheck[],
): Outcome<string[], "required-check" | "reviewer-check" | "draft-review"> {
  const current = latest(checks);
  const required = new Set([
    ...selected.requiredChecks,
    ...policy.ciRequiredChecks,
    ...checks.filter((check) => check.required).map((check) => check.name),
  ]);
  for (const name of required) {
    if (!passed(current.filter((check) => check.name === name)))
      return failed(
        "required-check",
        `required check ${name} has not passed on the certified head`,
      );
  }
  const review = current.filter(
    (check) =>
      check.app === policy.reviewerApp && check.name === selected.reviewerCheck,
  );
  if (!passed(review))
    return failed(
      "reviewer-check",
      `${policy.reviewerApp}'s ${selected.reviewerCheck} check has not passed on the certified head`,
    );
  required.add(selected.reviewerCheck);
  for (const app of policy.draftSkippingReviewers) {
    const runs = current.filter((check) => check.app === app);
    if (!passed(runs))
      return failed(
        "draft-review",
        `${app} has not completed its checks successfully on the certified head`,
      );
    for (const run of runs) required.add(run.name);
  }
  return ok([...required]);
}
