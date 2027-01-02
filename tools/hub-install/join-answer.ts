// Scope: whether this machine joins its own Hub. It does so for the one
// repository of the installer, and only after a yes to a question that the
// person has seen, or with `--join` naming that same repository.
import { shellQuote } from "../../plugin/shared/cli.ts";
import type { Prompter } from "./answers.ts";
import { HubInstallError } from "./staging.ts";

/** Refuse a `--join` that names another repository than the installer's. */
export function checkJoin(repository: string, given: string | undefined): void {
  if (
    given !== undefined &&
    given.trim().toLowerCase() !== repository.toLowerCase()
  )
    throw new HubInstallError(
      `--join names ${JSON.stringify(given)}, but this installation is for ${repository}`,
    );
}

/** Whether the person lets this machine join for `repository`. */
export async function confirmJoin({
  installed,
  repository,
  given,
  prompter,
}: {
  readonly installed: string;
  readonly repository: string;
  readonly given: string | undefined;
  readonly prompter: Prompter | undefined;
}): Promise<boolean> {
  checkJoin(repository, given);
  if (given !== undefined) return true;
  if (prompter !== undefined) {
    const answer = await prompter.ask(
      `This machine joins for ${repository}. Join? It may then take work for this repository, one agent at a time, for 90 days. This starts no agent. [y/N] `,
    );
    if (/^y(?:es)?$/i.test(answer.trim())) return true;
  }
  console.log(
    `Nobody said yes, so this run joins no machine. To join later, run this in the clone:
  sudo ${shellQuote(process.execPath)} --no-env-file tools/hub-install/finish-privileged.ts --installed ${shellQuote(installed)} --repository ${shellQuote(repository)} --join ${shellQuote(repository)}`,
  );
  return false;
}
