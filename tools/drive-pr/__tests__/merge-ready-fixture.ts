import {
  checkPattern,
  type MergeFacts,
  type ReadyRules,
} from "../../../packages/harness/src/skills/drive-pr/lib/merge-ready.ts";

export const HEAD = "a".repeat(40);

export const RULES: ReadyRules = {
  reviewerApp: "example-review",
  reviewerCheck: checkPattern("^ai[ _-]?review(\\s*\\(.+\\))?$"),
  ciHoldLabel: "ci:hold",
};

/** A converged pull request the reviewer app checked, mergeable and clean. */
export function facts(over: Partial<MergeFacts> = {}): MergeFacts {
  return {
    slug: "example-org/example-repo",
    number: 12,
    head: HEAD,
    converged: true,
    verifiedSha: HEAD,
    held: false,
    draft: false,
    mergeable: "MERGEABLE",
    mergeState: "CLEAN",
    mergeQueue: false,
    reviewDecision: null,
    authorAssociation: "MEMBER",
    authorRepositoryWriter: true,
    labels: [],
    unresolvedThreads: 0,
    checks: [
      {
        name: "AI review",
        app: "example-review",
        required: false,
        state: "success",
        startedAt: "2026-11-08T10:00:00Z",
      },
      {
        name: "test",
        app: "github-actions",
        required: true,
        state: "success",
        startedAt: "2026-11-08T10:00:00Z",
      },
    ],
    reviews: [],
    requested: [],
    methods: { squash: true, merge: true, rebase: false },
    partial: null,
    ...over,
  };
}
