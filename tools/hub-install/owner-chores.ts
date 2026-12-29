// Scope: starting the `owner-chores` command. It checks grants with generated
// validators, which a fresh clone lacks, so it is loaded only here, where that
// can be said. It generates nothing: as root it would leave the clone's owner
// files that they cannot replace.
import { cli } from "../../lib/cli.ts";
import { HubInstallError } from "./staging.ts";

const lacksGenerated = (error: unknown) =>
  error instanceof ResolveMessage &&
  /(?:^|\/)generated\//.test(error.specifier);

async function loadFlow() {
  try {
    return await import("./owner-chores-flow.ts");
  } catch (error) {
    if (!lacksGenerated(error)) throw error;
    throw new HubInstallError(
      "This clone has no generated files yet. Run `bun run generate` in it as its owner, without sudo, and then this command again.",
    );
  }
}

if (import.meta.main) cli(async () => await (await loadFlow()).main());
