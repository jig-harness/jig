// Scope: the skills' scripts as the program the tests start them with
// (`JIG_TEST_SKILL_PROGRAM`, plugin/shared/skill-program.ts). It runs them as
// `jig skill` does but installs no publication guard, since no harness is
// installed where they run: `publication.test.ts` covers the guard.
import {
  runScript,
  scriptCall,
} from "../../../packages/harness/src/skills/run.ts";

const call = await scriptCall(process.argv.slice(3));
if (call.ok) process.exitCode = await runScript(call.value);
else {
  console.error(call.reason);
  process.exitCode = 2;
}
