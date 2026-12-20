// Scope: the owner's commands for the publisher: see what waits to be pushed,
// and approve one proposal. Results go to standard output as one JSON line
// each, and a refusal goes to standard error as `code: reason`.
import { join } from "node:path";
import { parseArgs } from "node:util";
import { defaultStateDirectory } from "../enrollment/state.ts";
import { openPublications, repositoryDirectory } from "./publications.ts";

const COMMANDS = ["proposals", "approve"] as const;
type Command = (typeof COMMANDS)[number];

export const isPublication = (
  command: string | undefined,
): command is Command => COMMANDS.some((name) => name === command);

class Refused extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const invalid = (what: string) => new Refused("invalid-arguments", what);

/** Where a dispatcher with this state directory keeps its publications. */
const publisherDirectory = (state: string) => join(state, "publisher");

function readArguments(args: string[]) {
  try {
    return parseArgs({
      args,
      options: { state: { type: "string" } },
      allowPositionals: true,
    });
  } catch {
    throw invalid("Unknown or incomplete option");
  }
}

function perform(command: Command, args: string[]): object[] {
  const { values, positionals } = readArguments(args);
  const directory = publisherDirectory(values.state ?? defaultStateDirectory());
  const waiting = openPublications(directory).waiting();
  if (command === "proposals") {
    if (positionals.length > 0) throw invalid("proposals takes no name");
    return waiting.map(({ publication, prepared }) => ({
      ...prepared,
      approved: publication.approved(prepared.id),
      inspect: `git --git-dir=${repositoryDirectory(directory, prepared.repo)} show ${prepared.commit}`,
    }));
  }
  const [id, ...more] = positionals;
  if (!id || more.length > 0) throw invalid("Name the one proposal to approve");
  const found = waiting.find(({ prepared }) => prepared.id === id);
  if (!found)
    throw new Refused("not-found", "No proposal with this ID waits for you");
  found.publication.approve(id, Temporal.Now.instant().epochMilliseconds);
  const { workId, repo, branch } = found.prepared;
  return [{ approved: id, workId, repo, branch }];
}

export function publication(command: Command, args: string[]) {
  try {
    for (const line of perform(command, args))
      console.log(JSON.stringify(line));
  } catch (error) {
    console.error(
      error instanceof Refused
        ? `${error.code}: ${error.message}`
        : "internal-defect: The command could not finish",
    );
    process.exitCode = 1;
  }
}
