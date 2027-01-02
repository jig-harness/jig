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
    const [out, keyFile, sequenceText] = process.argv.slice(2);
    if (
      out === undefined ||
      keyFile === undefined ||
      sequenceText === undefined
    )
      throw new HubInstallError(
        "The build needs an output directory, a signing key and a release sequence",
      );
    const sequence = Number(sequenceText);
    if (!Number.isSafeInteger(sequence) || sequence < 1)
      throw new HubInstallError(
        `The release sequence ${sequenceText} is not a whole number from 1`,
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
      sequence,
      tools: TOOL_IDS.map((id) => lockedTool(id, pluginRoot)),
    });
    for (const name of ["hub", "front", "dispatcher", "app"])
      await buildPackage(root, `packages/${name}`, join(out, name));
    return 0;
  });
