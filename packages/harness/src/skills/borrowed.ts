// Scope: the scripts of other skills that a drive starts, while those skills
// keep them in the plugin.
import type { Scripts } from "./script.ts";

export const RESOLVE_REVIEW_COMMENTS: Scripts = {
  "list-unresolved-threads": async () =>
    (
      await import(
        "../../../../plugin/shared/review-threads/list-unresolved-threads.ts"
      )
    ).executeListUnresolvedThreads,
  "reply-to-thread": async () =>
    (
      await import(
        "../../../../plugin/skills/resolve-review-comments/scripts/reply-to-thread.ts"
      )
    ).main,
};

export const RESOLVE_CONFLICTS: Scripts = {
  history: async () =>
    (
      await import(
        "../../../../plugin/skills/resolve-conflicts/scripts/history.ts"
      )
    ).main,
};
