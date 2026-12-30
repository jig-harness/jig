// Scope: the administrator's commands about teams, as the administration socket
// runs them. A team names group values and machines, and never a person. What a
// team may hold is decided where the change is made.
import { isTeamGroup, TEAM_NAME } from "@jig/protocol/teams";
import type { Administration } from "../identity/index.ts";
import { type Input, InvalidCommand, text } from "./administration-input.ts";

function teamId(input: Input): string {
  const name = text(input, "team");
  if (!TEAM_NAME.test(name))
    throw new InvalidCommand(
      "name the team in lower case, with letters, digits, dots, dashes or underscores",
    );
  return name;
}

function texts(input: Input, field: string): readonly string[] {
  const values = input[field];
  if (!Array.isArray(values) || !values.every(isTeamGroup))
    throw new InvalidCommand(`invalid ${field}`);
  return values;
}

export const teamCommands: Readonly<
  Record<string, (operations: Administration, input: Input) => unknown>
> = {
  "team-list": (operations) => operations.teams(),
  "team-set": (operations, input) => {
    const groups = texts(input, "groups");
    if (!groups.length)
      throw new InvalidCommand("name the group of the team with --group");
    return operations.setTeam({
      teamId: teamId(input),
      groups,
      hostIds: texts(input, "machines"),
      actor: text(input, "actor"),
    });
  },
  "team-remove": (operations, input) =>
    operations.removeTeam({
      teamId: teamId(input),
      actor: text(input, "actor"),
    }),
};
