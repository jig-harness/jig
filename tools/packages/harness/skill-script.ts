/**
 * How a suite starts one of the local skills' scripts from this checkout, as
 * `jig skill` does but without its guard: a harness that is not installed can
 * prove no repository unmanaged, so it would refuse every write. These suites
 * are about what the scripts do; publication.test.ts and
 * local-scripts-end-to-end.test.ts are about the proof.
 */
import { basename, join } from "node:path";
import { mainExit } from "../../../plugin/shared/cli.ts";
import { DO_ITEM } from "../../../packages/harness/src/skills/do-item/lib/table.ts";
import { FOLLOWUP } from "../../../packages/harness/src/skills/followup/lib/table.ts";
import type { Scripts } from "../../../packages/harness/src/skills/script.ts";

const SKILLS: Readonly<Record<string, Scripts>> = {
  "do-item": DO_ITEM,
  followup: FOLLOWUP,
};

/** Bun's arguments that run `<skill>/<script>`; the script's own follow them. */
export const scriptArgs = (name: string): [string, string] => [
  join(import.meta.dir, "skill-script.ts"),
  name,
];

if (import.meta.main) {
  const [program = "", , name = "", ...args] = process.argv;
  const [skill = "", script = ""] = name.split("/");
  const load = SKILLS[skill]?.[script];
  if (load === undefined) throw new Error(`no script is called ${name}`);
  process.argv = [program, name, ...args];
  process.exitCode = await mainExit(basename(name), await load());
}
