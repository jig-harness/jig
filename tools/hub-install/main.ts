import { join, resolve } from "node:path";
import { cli, strictOptions } from "../../lib/cli.ts";
import { buildAndInstall } from "./build.ts";
import { INSTALL_ROOT } from "./install.ts";
import { HubInstallError } from "./staging.ts";

const USAGE =
  "usage: bun --no-env-file tools/hub-install/main.ts --key <private signing key path>";

if (import.meta.main)
  cli(async () => {
    const { values } = strictOptions(
      { options: { key: { type: "string" } } },
      USAGE,
    );
    if (!values.key) throw new HubInstallError(USAGE);
    if (process.platform !== "linux")
      throw new HubInstallError("The hub installer requires Linux");
    if (process.getuid?.() === 0)
      throw new HubInstallError(
        "Run the installer as the checkout owner. It uses sudo for the copy.",
      );
    const dir = await buildAndInstall(
      resolve(import.meta.dir, "../.."),
      values.key,
      INSTALL_ROOT,
      async (fd, commit, built) => {
        const child = Bun.spawn(
          [
            "sudo",
            "--",
            process.execPath,
            "--no-env-file",
            "--no-install",
            join(import.meta.dir, "install.ts"),
            commit,
            ...(built === undefined ? [] : [built]),
          ],
          { cwd: "/", stdin: fd, stdout: "pipe", stderr: "inherit" },
        );
        const installed = (await new Response(child.stdout).text()).trim();
        if ((await child.exited) !== 0)
          throw new HubInstallError("The protected copy did not complete");
        return installed;
      },
    );
    console.log(
      `Programs: ${dir}\nHarness trust key: ${join(dir, "harness/release.pub")}`,
    );
    return 0;
  });
