// Runs in the commit checkout so Bun and Git resolve every workspace input there.
import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cli } from "../../lib/cli.ts";
import { TOOL_IDS } from "../../packages/harness/src/tools.ts";
import { buildPackage } from "../packages/build-package.ts";
import { lockedTool, makeRelease } from "../packages/harness/release.ts";
import { writeWorkingArtifact } from "../plugin/artifact.ts";
import { HubInstallError } from "./staging.ts";

if (import.meta.main)
  cli(async () => {
    const [out, keyFile] = process.argv.slice(2);
    if (out === undefined || keyFile === undefined)
      throw new HubInstallError(
        "The build needs an output directory and a signing key",
      );

    const root = process.cwd();
    const plugin = join(out, "plugin-package");
    writeWorkingArtifact(root, plugin);
    const pluginRoot = join(plugin, "plugin");
    // This also generates the workspace protocol used by the other packages.
    await makeRelease({
      root,
      out: join(out, "harness"),
      key: createPrivateKey(readFileSync(keyFile)),
      sequence: 1,
      tools: TOOL_IDS.map((id) => lockedTool(id, pluginRoot)),
    });
    for (const name of ["hub", "front", "dispatcher", "app"])
      await buildPackage(root, `packages/${name}`, join(out, name));
    return 0;
  });
