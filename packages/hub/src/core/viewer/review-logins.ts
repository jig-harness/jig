// Scope: which login of a person a review request must name, for each owner of
// the repositories they may read.
import type { ViewerHelloReply } from "@jig/protocol/contract";
import { repositoriesWith } from "./access.ts";
import { forgeLoginFor, repositoryOwner, type ViewerAccess } from "./ports.ts";
import { compareStrings } from "./sorted.ts";

export type ReviewLogins = Readonly<
  NonNullable<ViewerHelloReply["payload"]["reviewLogins"]>
>;

const FORGE = "github.com";

/** The logins the Hub can place at an owner. An owner is left out where it
 * cannot tell: a login recorded for one owner says nothing about another. */
export function reviewLoginsOf(access: ViewerAccess): ReviewLogins {
  const repositories = repositoriesWith(access, "work.read");
  const owners = [...new Set(repositories.map(repositoryOwner))].sort(
    compareStrings,
  );
  const placed = new Map<string, string[]>();
  for (const owner of owners) {
    const login = forgeLoginFor(access, `${owner}/`)?.toLowerCase();
    if (login) placed.set(login, [...(placed.get(login) ?? []), owner]);
  }
  const recorded = [...placed].map(([id, at]) => ({
    source: FORGE,
    id,
    owners: at,
  }));
  if (owners.length !== 1) return recorded;
  // An account that was only stated has no owner of its own. With one owner to
  // read, and one account at the forge, there is nothing to mix up.
  const hasRecord = !!access.forgeLogin || !!access.forgeLogins;
  const stated = new Map<string, Set<string>>();
  for (const { source, id } of access.workIdentities ?? [])
    if (source !== FORGE || !hasRecord)
      stated.set(
        source,
        (stated.get(source) ?? new Set()).add(id.toLowerCase()),
      );
  return [
    ...recorded,
    ...[...stated].flatMap(([source, [id, second]]) =>
      id !== undefined && second === undefined ? [{ source, id, owners }] : [],
    ),
  ];
}
