// Scope: how a moved script starts another one, as a process of the harness
// itself. Loading this also tells the code shared with the plugin, so it never
// looks for an installed harness from inside one, and which plugin version it
// was built with: the scripts report it, and the compiled program has no
// plugin manifest beside it.
import pluginManifest from "../../../../plugin/.claude-plugin/plugin.json";
import { declarePluginVersion } from "../../../../plugin/shared/plugin-version.ts";
import {
  runSibling,
  setSkillProgram,
  skillArgv,
} from "../../../../plugin/shared/skill-program.ts";
import { selfCommand } from "../self.ts";

setSkillProgram(selfCommand([]));
declarePluginVersion(pluginManifest.version);

export { runSibling, skillArgv };
