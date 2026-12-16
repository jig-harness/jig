/**
 * Says whether this machine can run confined checks: it tries everything a
 * check must not reach from inside the sandbox, prints what came of each, and
 * ends with the verdict.
 *
 *   bun tools/procedures/verify-host.ts
 *
 * Exit: 0 it confines a check, 1 it does not (with the reason), 2 usage.
 */
import { cli, strictOptions } from "../../lib/cli.ts";
import { examineHost } from "./examination.ts";

const USAGE = "usage: bun tools/procedures/verify-host.ts";

cli(async () => {
  strictOptions({ args: Bun.argv.slice(2), options: {} }, USAGE);
  const { probes, runner } = await examineHost();
  for (const { name, denied, detail } of probes)
    console.log(`${denied ? "denied" : "NOT DENIED"}  ${name}: ${detail}`);
  if (!runner.ok) {
    console.log(`refused: ${runner.failure.reason}`);
    return 1;
  }
  console.log(
    `confined: a check on this machine is denied all of the above (identity ${runner.value.identity})`,
  );
  return 0;
});
