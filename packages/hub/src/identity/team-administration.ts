// Scope: what an administrator does about teams on the server itself: list them,
// make one what it should be, and remove one. A machine that a change takes from
// somebody is gone from their pages before the answer.
import type { GroupTeam } from "../core/viewer/group-access.ts";
import type { StoredTeam } from "../storage/team-records.ts";
import type { IdentityContext } from "./context.ts";
import { accepted } from "./refusals.ts";
import type { ViewerSessions } from "./viewer-sessions.ts";

const view = ({ teamId, groups, hostIds, status, revision }: StoredTeam) => ({
  team: teamId,
  groups,
  machines: hostIds,
  status,
  revision,
});

export function teamAdministration(
  { hub }: Pick<IdentityContext, "hub">,
  { directory }: Pick<ViewerSessions, "directory">,
) {
  /** Wake held reads first, then carry the new revisions to every partition,
   * those too that an earlier try left behind. */
  async function confirmed(change: ReturnType<typeof hub.setTeam>) {
    const { team, narrowed, changed } = accepted(await change);
    for (const principalId of narrowed) directory.announce(principalId);
    accepted(await hub.resumeGrants());
    return { ...view(team), changed };
  }

  return {
    /** Every team, and a damaged one by its name alone. */
    teams: () =>
      [
        ...hub.teams().map(view),
        ...hub
          .damagedTeams()
          .map((team) => ({ team, status: "damaged" as const })),
      ].toSorted((a, b) => (a.team < b.team ? -1 : 1)),
    setTeam: ({ actor, ...team }: GroupTeam & { readonly actor: string }) =>
      confirmed(hub.setTeam(team, actor)),
    removeTeam: ({ teamId, actor }: Record<"teamId" | "actor", string>) =>
      confirmed(hub.removeTeam(teamId, actor)),
  };
}
