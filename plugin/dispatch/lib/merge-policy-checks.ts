import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { parseMs } from "../../shared/time.ts";
import {
  draftSkipperPending,
  readyMarkedAt,
} from "../../skills/drive-pr/scripts/lib/announce-draft-skippers.ts";
import type { HeadCheck } from "../../skills/drive-pr/scripts/lib/merge-ready.ts";
import type { CheckRun } from "../../skills/drive-pr/scripts/lib/status/evidence.ts";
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

/** Adapt the snapshot's check fields to the drive's post-Ready predicate. */
function checkRun(check: HeadCheck): CheckRun {
  const pending = check.state === "pending";
  return {
    name: check.name,
    status: pending ? "in_progress" : "completed",
    conclusion: pending ? null : check.state,
    app: check.app ?? "",
    title: "",
    id: check.id ?? 0,
    started: check.startedAt,
    completed: check.completedAt ?? null,
  };
}

/** When the pull request was last marked Ready, which draft-skipping reviewers must postdate. */
function readyTime(
  policy: MergePolicy,
  timeline: readonly unknown[] | null | undefined,
): Outcome<string | null, "draft-review"> {
  if (policy.draftSkippingReviewers.length === 0) return ok(null);
  if (timeline == null)
    return failed(
      "draft-review",
      "the pull request timeline needed to verify post-Ready reviews did not read",
    );
  const marked = readyMarkedAt(timeline);
  return marked === null
    ? failed(
        "draft-review",
        "the pull request's Ready timeline is not readable",
      )
    : ok(marked.readyAt);
}

/** The check names of each draft-skipping reviewer, all passed since the latest Ready event. */
function draftReviews(
  policy: MergePolicy,
  current: readonly HeadCheck[],
  head: string,
  timeline: readonly unknown[] | null | undefined,
): Outcome<string[], "draft-review"> {
  const ready = readyTime(policy, timeline);
  if (!ready.ok) return ready;
  const names: string[] = [];
  for (const app of policy.draftSkippingReviewers) {
    const runs = current.filter((check) => check.app === app);
    if (!passed(runs))
      return failed(
        "draft-review",
        `${app} has not completed its checks successfully on the certified head`,
      );
    if (
      ready.value !== null &&
      runs.length > 1 &&
      runs.some((run) => run.id == null)
    )
      return failed(
        "draft-review",
        `${app}'s check attempts cannot be ordered against the latest Ready event`,
      );
    const pending = draftSkipperPending(
      runs.map(checkRun),
      app,
      head,
      ready.value,
    );
    if (pending !== null) return failed("draft-review", pending);
    for (const run of runs) names.push(run.name);
  }
  return ok(names);
}

/** Every policy check, required forge check, and app review must pass on the certified head. */
export function mergeChecks(
  policy: MergePolicy,
  selected: MergeClass,
  checks: readonly HeadCheck[],
  head: string,
  timeline?: readonly unknown[] | null,
): Outcome<string[], "required-check" | "reviewer-check" | "draft-review"> {
  const current = latest(checks);
  const required = new Set([
    ...selected.requiredChecks,
    ...policy.ciRequiredChecks,
    ...checks.filter((check) => check.required).map((check) => check.name),
  ]);
  for (const name of required) {
    const evidence = current.filter((check) => check.name === name);
    // A policy-only name trusts an authenticated App's check run, never an
    // arbitrary legacy status. A legacy status counts only when the forge
    // independently marks that context as required.
    if (
      !passed(evidence) ||
      !evidence.some((check) => check.required || check.app !== null)
    )
      return failed(
        "required-check",
        `required check ${name} has not passed from a trusted producer on the certified head`,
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
  const skipped = draftReviews(policy, current, head, timeline);
  if (!skipped.ok) return skipped;
  for (const name of skipped.value) required.add(name);
  return ok([...required]);
}
