// Scope: whether the review of a pull request was asked of the person who looks,
// by name and not of a team.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import type { LiveState } from "./live-viewer.ts";

type Authority = LiveState["authority"];
type Pull = Pick<ViewerRowUpdate, "requestedReviewers" | "workId" | "repoId">;

const ownerOf = (repoId: string) => repoId.split("/")[0]?.toLowerCase();

const placeOf = ({ workId, repoId }: Pull) => ({
  forge: /^pull:([^:]+):/.exec(workId)?.[1],
  owner: ownerOf(repoId),
});

/** The logins asked by name. A team has its organization before its name. */
const namesOf = ({ requestedReviewers = [] }: Pull) =>
  requestedReviewers
    .filter((name) => !name.includes("/"))
    .map((name) => name.toLowerCase());

/** A Hub from before `reviewLogins` gives logins without their owners. Use a
 * single login only when every readable repository is under this owner. */
function loginWithoutOwners(
  authority: NonNullable<Authority>,
  { forge, owner }: ReturnType<typeof placeOf>,
): string | undefined {
  const { repositories, workIdentities = [] } = authority;
  if (
    !repositories?.length ||
    repositories.some((repo) => ownerOf(repo) !== owner)
  )
    return undefined;
  const logins = new Set(
    workIdentities
      .filter(({ source }) => source === forge)
      .map(({ id }) => id.toLowerCase()),
  );
  return logins.size === 1 ? [...logins][0] : undefined;
}

/** The person's login where this pull request is: at its forge and its owner. */
function loginAt(pull: Pull, authority: NonNullable<Authority>) {
  const place = placeOf(pull);
  const { forge, owner } = place;
  if (!forge || !owner) return undefined;
  const { reviewLogins } = authority;
  return reviewLogins
    ? reviewLogins
        .find(
          ({ source, owners }) => source === forge && owners.includes(owner),
        )
        ?.id.toLowerCase()
    : loginWithoutOwners(authority, place);
}

export function reviewAsked(pull: Pull, authority: Authority): boolean {
  const names = authority ? namesOf(pull) : [];
  if (!authority || !names.length) return false;
  const login = loginAt(pull, authority);
  return login !== undefined && names.includes(login);
}

/** Whether somebody is asked by name where the Hub said it knows no login of
 * the person, so that nobody can tell if it is them. */
export const mayBeAsked = (pull: Pull, authority: Authority): boolean =>
  !!authority?.reviewLogins &&
  namesOf(pull).length > 0 &&
  loginAt(pull, authority) === undefined;
