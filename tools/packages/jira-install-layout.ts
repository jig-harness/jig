// Scope: where the tests of `tools/hub-install/jira.ts` put each directory of
// the machine.
import { join } from "node:path";
import { type HubInstallLayout, layoutWith } from "../hub-install/layout.ts";

export const layoutIn = (root: string): HubInstallLayout =>
  layoutWith({
    installRoot: join(root, "opt"),
    etcDir: join(root, "etc"),
    hubHome: join(root, "hub-home"),
    runDir: join(root, "run"),
    systemdDir: join(root, "systemd"),
    lockFile: join(root, "lock", "install.lock"),
    marker: join(root, "etc", "hub-install"),
  });
