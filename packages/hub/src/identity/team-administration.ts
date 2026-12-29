// Scope: a change of a team, as the server's own command and an agent's token
// both make it, and what the administrator does about teams on the server. A
// machine that a change takes from somebody is gone from their pages before the
// answer.
import type { GroupTeam } from "../core/viewer/group-access.ts";
import { type RefusalCode, RequestRefusal } from "../server/refusal.ts";
import type { Decision } from "../storage/connection.ts";
import type { StoredTeam } from "../storage/team-records.ts";
import type { TeamRequest } from "../storage/teams.ts";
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

/** Every team, and a damaged one by its name alone. */
export const teamList = (
  hub: Pick<IdentityContext["hub"], "teams" | "damagedTeams">,
) =>
  [
    ...hub.teams().map(view),
    ...hub.damagedTeams().map((team) => ({ team, status: "damaged" as const })),
  ].toSorted((a, b) => (a.team < b.team ? -1 : 1));

const refusedAs = (code: RefusalCode, reason?: string) =>
  new RequestRefusal(code, undefined, undefined, reason);

/** The decision, or its refusal as the caller reads it. */
export function acceptedTeam<
  Result extends Decision & { readonly problem?: string },
>(result: Result): Extract<Result, { ok: true }> {
  if (!result.ok) {
    if (result.problem !== undefined)
      throw refusedAs("invalid-request", result.problem);
    if (result.code === "grant-unavailable") throw refusedAs("grant-changed");
    if (result.code === "quarantine-active") throw refusedAs(result.code);
    if (result.code === "stale-revision")
      throw refusedAs(
        result.code,
        "The team has another revision, or its name is in use: read the list again",
      );
  }
  return accepted(result);
}

export type TeamChanges = ReturnType<typeof teamChanges>;

export function teamChanges(
  { hub }: Pick<IdentityContext, "hub">,
  { directory }: Pick<ViewerSessions, "directory">,
) {
  /** Wake held reads first, then carry the new revisions to every partition,
   * those too that an earlier try left behind. */
  return async (request: TeamRequest) => {
    const { team, narrowed, changed } = acceptedTeam(
      await hub.changeTeam(request),
    );
    for (const principalId of narrowed) directory.announce(principalId);
    accepted(await hub.resumeGrants());
    return { team, changed };
  };
}

export function teamAdministration(
  { hub }: Pick<IdentityContext, "hub">,
  change: TeamChanges,
) {
  const byAdministrator = async (
    teamId: string,
    terms: TeamRequest["terms"],
    administrator: string,
  ) => {
    const { team, changed } = await change({
      teamId,
      terms,
      author: { administrator },
    });
    return { ...view(team), changed };
  };
  return {
    teams: () => teamList(hub),
    setTeam: ({
      teamId,
      groups,
      hostIds,
      actor,
    }: GroupTeam & { readonly actor: string }) =>
      byAdministrator(teamId, { groups, hostIds }, actor),
    removeTeam: ({ teamId, actor }: Record<"teamId" | "actor", string>) =>
      byAdministrator(teamId, null, actor),
  };
}
