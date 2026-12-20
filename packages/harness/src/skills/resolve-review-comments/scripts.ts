// Scope: the `resolve-review-comments` skill's scripts.
import { given, type Scripts } from "../script.ts";

export const SCRIPTS: Scripts = {
  "await-round": async () => (await import("./await-round.ts")).main,
  "consumer-config": async () => (await import("./consumer-config.ts")).main,
  converge: async () => (await import("./converge.ts")).main,
  "current-round": async () => (await import("./current-round.ts")).main,
  "defer-batch": async () => (await import("./defer-batch.ts")).main,
  "defer-in-pr": async () => (await import("./defer-in-pr.ts")).main,
  "dismiss-alert": async () => (await import("./dismiss-alert.ts")).main,
  "enumerate-threads": async () =>
    (await import("./enumerate-threads.ts")).main,
  "file-deferred": async () => (await import("./file-deferred.ts")).main,
  "jig-config": async () => given((await import("./jig-config.ts")).main),
  "list-scanner-annotations": async () =>
    (await import("./list-scanner-annotations.ts")).main,
  "list-unresolved-threads": async () =>
    (
      await import(
        "../../../../../plugin/shared/review-threads/list-unresolved-threads.ts"
      )
    ).executeListUnresolvedThreads,
  "reply-to-thread": async () => (await import("./reply-to-thread.ts")).main,
  "resolve-thread": async () =>
    (
      await import(
        "../../../../../plugin/shared/review-threads/resolve-thread.ts"
      )
    ).executeResolveThread,
  "triage-ladder": async () => (await import("./triage-ladder.ts")).main,
  "unresolve-thread": async () =>
    (
      await import(
        "../../../../../plugin/shared/review-threads/unresolve-thread.ts"
      )
    ).executeUnresolveThread,
};
