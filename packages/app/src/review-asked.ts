// Scope: whether the review of a pull request was asked of the person who looks,
// by name and not of a team.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import type { LiveState } from "./live-viewer.ts";

const ownerOf = (repoId: string) => repoId.split("/")[0]?.toLowerCase();

/** Hello gives logins but loses their owner association. Use a single login
 * only when hello also puts every readable repository under this owner. */
export function reviewAsked(
  { requestedReviewers, workId, repoId }: ViewerRowUpdate,
  authority: LiveState["authority"],
): boolean {
  const forge = /^pull:([^:]+):/.exec(workId)?.[1];
  const owner = ownerOf(repoId);
  const repos = authority?.repositories;
  if (
    !requestedReviewers?.length ||
    !forge ||
    !owner ||
    !repos?.length ||
    repos.some((repo) => ownerOf(repo) !== owner)
  )
    return false;
  const logins = new Set(
    authority?.workIdentities
      ?.filter(({ source }) => source === forge)
      .map(({ id }) => id.toLowerCase()),
  );
  return (
    logins.size === 1 &&
    requestedReviewers.some(
      (login) => !login.includes("/") && logins.has(login.toLowerCase()),
    )
  );
}
