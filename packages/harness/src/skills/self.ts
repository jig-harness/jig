// Scope: how a moved script starts another one, as a process of the harness
// itself. Loading this also tells the code shared with the plugin, so it never
// looks for an installed harness from inside one.
import {
  setSkillProgram,
  skillArgv,
} from "../../../../plugin/shared/skill-program.ts";
import { selfCommand } from "../self.ts";

setSkillProgram(selfCommand([]));

export { skillArgv };
