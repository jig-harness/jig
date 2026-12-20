// Scope: the harness run from its sources, as the program the tests start the
// skills' scripts with (`JIG_TEST_SKILL_PROGRAM`,
// plugin/shared/skill-program.ts): no harness is installed where they run.
// Like the launcher of an installed harness, it leaves out the variables that
// change the program, which the harness otherwise refuses to start with.
import { altersRuntime } from "../../../packages/harness/src/agent-env.ts";

for (const name of Object.keys(process.env))
  if (altersRuntime(name)) delete process.env[name];

await import("../../../packages/harness/src/main.ts");
