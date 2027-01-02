// Scope: how a moved script starts another one, as a process of the harness
// itself. Loading this also tells the code shared with the plugin, so it never
// looks for an installed harness from inside one, and which plugin version the
// scripts report: the installed plugin's own, which its release wrote in. The
// compiled program has no plugin manifest beside it, so without a usable
// installed copy it names the one it was built with.
import pluginManifest from "../../../../plugin/.claude-plugin/plugin.json";
import {
  declarePluginVersion,
  manifestVersion,
} from "../shared/plugin-version.ts";
import {
  runSibling,
  setSkillProgram,
  skillArgv,
} from "../../../../plugin/shared/skill-program.ts";
import { selfCommand } from "../self.ts";
import { installedPlugin } from "./plugin-skills.ts";

setSkillProgram(selfCommand([]));
declarePluginVersion(() => {
  const plugin = installedPlugin();
  return (
    (plugin.ok ? manifestVersion(plugin.value) : null) ?? pluginManifest.version
  );
});

export { runSibling, skillArgv };
