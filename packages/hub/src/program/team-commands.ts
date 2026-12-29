// Scope: the administrator's commands about teams, as the administration socket
// runs them. A team names group values and machines, and never a person.
import type { Administration } from "../identity/index.ts";
import { type Input, InvalidCommand, text } from "./administration-input.ts";

const NAME = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const MAX_ENTRIES = 200;

function teamId(input: Input): string {
  const name = text(input, "team");
  if (!NAME.test(name))
    throw new InvalidCommand(
      "name the team in lower case, with letters, digits, dots, dashes or underscores",
    );
  return name;
}

function texts(input: Input, field: string): readonly string[] {
  const values = input[field];
  if (
    !Array.isArray(values) ||
    values.length > MAX_ENTRIES ||
    !values.every(
      (value): value is string =>
        typeof value === "string" &&
        value !== "" &&
        value.length <= 256 &&
        value.isWellFormed(),
    )
  )
    throw new InvalidCommand(`invalid ${field}`);
  return values;
}

/** The machines of a team, each enrolled and shared. The storage decides this
 * again. Here the answer says which one is wrong. */
function machines(operations: Administration, input: Input) {
  const hostIds = texts(input, "machines");
  const enrolled = new Map(
    operations.hosts().map((host) => [host.hostId, host]),
  );
  for (const hostId of hostIds) {
    const host = enrolled.get(hostId);
    if (host?.status !== "active")
      throw new InvalidCommand(`no enrolled machine has the ID ${hostId}`);
    if (host.hostKind !== "shared")
      throw new InvalidCommand(
        `${hostId} is a personal machine, and a team has shared machines only`,
      );
  }
  return hostIds;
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
      hostIds: machines(operations, input),
      actor: text(input, "actor"),
    });
  },
  "team-remove": (operations, input) =>
    operations.removeTeam({
      teamId: teamId(input),
      actor: text(input, "actor"),
    }),
};
