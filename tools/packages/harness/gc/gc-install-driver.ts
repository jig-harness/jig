// Runs `jig gc <arguments>` with the program that install schedules named by
// JIG_TEST_PROGRAM, in place of the installed harness a signed record names.
import { runHostCommand } from "../../../../packages/harness/src/host-commands.ts";
import { FixtureError } from "./receipt-of.ts";
import { ok } from "../../../../plugin/shared/outcome.ts";

const program = process.env.JIG_TEST_PROGRAM ?? "";
process.exitCode = await runHostCommand(
  "gc",
  process.argv.slice(2),
  () => {
    throw new FixtureError("the driver reads no installation record");
  },
  () => ok(program),
);
