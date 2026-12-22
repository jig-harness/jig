import {
  isTrustedTrackerAssociation,
  repositoryAuthorTrust,
} from "../trusted-authors.ts";
import {
  parseRef,
  repoOf,
  slug,
} from "../../../../../plugin/shared/tracker/github/refs.ts";
import { canWrite } from "./github/assigner.ts";
import { defaultTransport } from "./github/transport.ts";
import type { Tracker } from "../../../../../plugin/shared/tracker/port.ts";

interface CommentAuthor {
  author?: string;
  authorAssociation?: string;
  self?: boolean;
}

/** Resolve authors using the rules of the tracker that supplied the comments. */
export function trackerCommentTrust(
  tracker: Pick<Tracker, "adapter" | "team" | "instance">,
  key: string,
  signal?: AbortSignal,
) {
  const ref =
    tracker.adapter === "github" ? parseRef(key, repoOf(tracker.team)) : null;
  const direct = (tracker.instance ?? "").includes("://");
  const repositoryTrust =
    ref === null
      ? null
      : repositoryAuthorTrust(slug(ref), {
          ...(signal === undefined ? {} : { signal }),
          ...(direct
            ? {
                // The endpoint is not what a kept answer is keyed by.
                permissionStore: null,
                async readPermission(repo, login, options) {
                  const deadline = AbortSignal.timeout(
                    (options.timeoutSec ?? 10) * 1000,
                  );
                  const bounded =
                    options.signal === undefined
                      ? deadline
                      : AbortSignal.any([options.signal, deadline]);
                  const transport = defaultTransport(process.env, repo);
                  return (await canWrite(
                    { home: ref, transport },
                    login,
                    bounded,
                  ))
                    ? "write"
                    : null;
                },
              }
            : {}),
        });
  return (comment: CommentAuthor): Promise<boolean> => {
    if (comment.self === true) return Promise.resolve(true);
    const association = comment.authorAssociation ?? "";
    if (tracker.adapter !== "github")
      return Promise.resolve(isTrustedTrackerAssociation(association));
    return repositoryTrust
      ? repositoryTrust(comment.author ?? "", association).then(
          (trusted) => trusted === true,
        )
      : Promise.resolve(false);
  };
}
