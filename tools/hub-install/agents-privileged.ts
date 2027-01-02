// Scope: the root step of the agents' setup, started through sudo with the
// path of a private job file. No credential value is named in its arguments.
import { cli, strictOptions } from "../../lib/cli.ts";
import { setupAgents } from "./agents.ts";
import { layoutWith } from "./layout.ts";
import { HubInstallError, lockedFile } from "./staging.ts";

const USAGE =
  "usage: bun --no-env-file tools/hub-install/agents-privileged.ts --job <staging job file>";

async function run(args: readonly string[]) {
  const { values } = strictOptions(
    {
      args: [...args],
      options: { job: { type: "string" } },
    },
    USAGE,
  );
  if (!values.job || process.getuid?.() !== 0) throw new HubInstallError(USAGE);
  const { job: jobPath } = values;
  return await lockedFile(layoutWith({}).lockFile, () =>
    setupAgents({ jobPath }),
  );
}

if (import.meta.main)
  cli(async () => {
    const result = await run(process.argv.slice(2));
    console.log(JSON.stringify(result));
    return 0;
  });
