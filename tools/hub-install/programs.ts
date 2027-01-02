// Runs in the commit checkout so Bun and Git resolve every workspace input there.
import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cli } from "../../lib/cli.ts";
import { TOOL_IDS } from "../../packages/harness/src/tools.ts";
import { buildPackage } from "../packages/build-package.ts";
import { makeRelease } from "../packages/harness/release.ts";
import { checkoutBuild } from "../packages/release/identity.ts";
import { buildPlugin } from "../packages/release/plugin.ts";
import { HubInstallError } from "./staging.ts";

if (import.meta.main)
  cli(async () => {
    const given = process.argv.slice(2).filter((word) => word !== "");
    if (given.length !== 4)
      throw new HubInstallError(
        "The build needs an output directory, a signing key, its number and its day",
      );
    const [out, keyFile, sequence, date] = given as [
      string,
      string,
      string,
      string,
    ];

    const root = process.cwd();
    const build = checkoutBuild(root);
    const plugin = buildPlugin(root, join(out, "plugin-package"), build);
    // This also generates the workspace protocol used by the other packages.
    await makeRelease({
      root,
      out: join(out, "harness"),
      key: createPrivateKey(readFileSync(keyFile)),
      sequence: Number(sequence),
      date,
      plugin,
      tools: TOOL_IDS,
    });
    for (const name of ["hub", "front", "dispatcher", "app"])
      await buildPackage(root, `packages/${name}`, join(out, name), build);
    return 0;
  });
