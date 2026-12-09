/**
 * A merged pull request whose hub read passes the per-target fact cap: more
 * check runs on its head than one target's facts hold. The tests of the
 * capped read (`world-reader-capped.test.ts`) and of how the store confirms
 * its facts (`world-capped-merge.test.ts`) read it.
 */
import { ok } from "../../../shared/outcome.ts";
import { isoFromMs } from "../../../shared/time.ts";
import type { UnitContext } from "../unit.ts";
import { worldReader } from "../world-reader.ts";
import { pullDetailsAnswer } from "./fake-ports.ts";

export const repository = "owner/project";
const head = "a".repeat(40);

/** PR #7, merged at `now` less 30 seconds, with labels and a description. */
export function mergedPull(now: number) {
  const at = isoFromMs(now - 60_000);
  const mergedAt = isoFromMs(now - 30_000);
  return {
    number: 7,
    updated_at: mergedAt,
    created_at: at,
    merged_at: mergedAt,
    merged: true,
    merge_commit_sha: "b".repeat(40),
    title: "Work",
    body: "Closes #3",
    state: "closed",
    draft: false,
    html_url: `https://github.com/${repository}/pull/7`,
    user: { login: "maintainer" },
    base: { ref: "main", sha: "c".repeat(40) },
    head: { sha: head, ref: "feature/7", repo: { full_name: repository } },
    labels: [{ name: "drive" }, { name: "area:dispatch" }],
  };
}

/** More check runs on PR #7's head than one target's facts hold. */
function checks(now: number) {
  const at = isoFromMs(now - 60_000);
  return Array.from({ length: 520 }, (_, index) => ({
    id: index + 1,
    name: `check-${index}`,
    status: "completed",
    conclusion: "success",
    head_sha: head,
    completed_at: at,
    details_url: `https://ci.example/${index + 1}`,
    check_suite: { id: 1 },
  }));
}

/** A context whose deadline is 30 seconds after `now`. */
export const unitAt = (now: number): UnitContext => ({
  unit: "test",
  signal: new AbortController().signal,
  deadlineAt: now + 30_000,
});

/** PR #7's read at `now`, against a forge that answers it as `mergedPull`. */
export function readCappedPull(now: number) {
  const pull = mergedPull(now);
  const runs = checks(now);
  const reader = worldReader(
    {
      clock: { now: () => now },
      outbound: {
        call: async (_context, request) => {
          if (request.path === "/graphql") return pullDetailsAnswer();
          let body: unknown = [];
          if (request.path.endsWith("/pulls/7")) body = pull;
          if (request.path.includes("/labels?")) body = pull.labels;
          if (request.path.includes("/check-runs?"))
            body = { check_runs: runs };
          return ok({ body, status: 200, notModified: false });
        },
      },
    },
    [],
  );
  return reader.read(unitAt(now), {
    partition: `repo:${repository}`,
    target: "pull:7",
    kind: "pull",
    active: false,
  });
}
