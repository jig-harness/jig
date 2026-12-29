// Scope: the decisions about teams: replace one, or remove it. Whoever a change
// takes a machine from gets a new grant revision with it, so an open page starts
// over and nothing prepared under the wider scope is admitted.
import type { GroupTeam } from "../core/viewer/group-access.ts";
import { uniqueSorted } from "../core/viewer/sorted.ts";
import {
  changed,
  type Queries,
  readQuery,
  refuse,
  safeInteger,
  unchanged,
} from "./connection.ts";
import { insertEvent, readEnrollment } from "./enrollment-records.ts";
import { canonicalJson } from "./records.ts";
import type { RecoveryMutation } from "./recovered.ts";
import {
  readDamagedTeams,
  readTeam,
  readTeams,
  type StoredTeam,
} from "./team-records.ts";
import { readMapping, renewNarrowed } from "./viewers.ts";

const termsOf = ({ groups, hostIds }: Pick<GroupTeam, "groups" | "hostIds">) =>
  canonicalJson({ groups, hostIds });

export function teamOperations(
  mutate: RecoveryMutation,
  read: Queries,
  now: () => number,
) {
  function write(
    tx: Queries,
    team: Omit<StoredTeam, "version" | "revision">,
    revision: number,
  ) {
    const nowMs = safeInteger(now(), "Hub clock");
    const { teamId, actor } = team;
    const grants = readMapping(tx)?.record.grants ?? [];
    const before = { grants, teams: readTeams(tx) };
    const body: StoredTeam = { version: 1, ...team, revision };
    insertEvent(tx, "team", teamId, revision, teamId, nowMs, body);
    const after = { grants, teams: readTeams(tx) };
    const narrowed = renewNarrowed(tx, before, after, actor, nowMs);
    return { ...changed, team: body, narrowed };
  }

  return {
    teams: () => readQuery(() => readTeams(read)),
    damagedTeams: () => readQuery(() => readDamagedTeams(read)),

    /** Make this team exactly this. Each machine must be one that is enrolled
     * now and shared. The caller may report it only after every partition
     * applied the new revisions. */
    setTeam({ teamId, ...terms }: GroupTeam, actor: string) {
      return mutate("directory", [], (tx) => {
        const groups = uniqueSorted(terms.groups);
        const hostIds = uniqueSorted(terms.hostIds);
        for (const hostId of hostIds) {
          const host = readEnrollment(tx, hostId);
          if (host?.status !== "active") return refuse("not-found");
          if (host.hostKind !== "shared") return refuse("outside-scope");
        }
        const prior = readTeam(tx, teamId);
        if (
          prior?.team?.status === "active" &&
          termsOf(prior.team) === termsOf({ groups, hostIds })
        )
          return { ...unchanged, team: prior.team, narrowed: [] };
        return write(
          tx,
          { teamId, groups, hostIds, status: "active", actor },
          (prior?.revision ?? 0) + 1,
        );
      });
    },

    /** End a team. Its revisions go on, so a team made again under the name is
     * never taken for the one that ended. */
    removeTeam(teamId: string, actor: string) {
      return mutate("directory", [], (tx) => {
        const prior = readTeam(tx, teamId);
        if (!prior) return refuse("not-found");
        const { team, revision } = prior;
        if (team?.status === "removed")
          return { ...unchanged, team, narrowed: [] };
        return write(
          tx,
          { teamId, groups: [], hostIds: [], status: "removed", actor },
          revision + 1,
        );
      });
    },
  };
}
