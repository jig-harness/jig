import { join, resolve } from "node:path";
import { cli, strictOptions } from "../../lib/cli.ts";
import { isRecord } from "../../lib/record.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import { buildAndInstall } from "./build.ts";
import { INSTALL_ROOT } from "./install.ts";
import { layoutWith } from "./layout.ts";
import { checkMachine } from "./machine.ts";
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
    const layout = layoutWith({});
    const report = checkMachine({ layout });
    console.log("Checking this machine (nothing changes yet)");
    for (const check of report.checks) console.log(`  ok  ${check.detail}`);
    console.log("Building the programs from this clone");
    let result: { readonly dashboardOrigin: string } | undefined;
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
            join(import.meta.dir, "privileged.ts"),
            commit,
            built ?? "",
          ],
          { cwd: "/", stdin: fd, stdout: "pipe", stderr: "pipe" },
        );
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        if (exitCode !== 0) {
          if (stderr.trim()) console.error(stderr.trim());
          throw new HubInstallError("The protected install did not complete");
        }
        let installed = "";
        for (const line of stdout.trim().split("\n")) {
          if (!line.startsWith("{")) continue;
          try {
            const parsed: unknown = JSON.parse(line);
            if (isRecord(parsed)) {
              if (typeof parsed.installed === "string")
                installed = parsed.installed;
              if (typeof parsed.dashboardOrigin === "string")
                result = { dashboardOrigin: parsed.dashboardOrigin };
            }
          } catch (error) {
            swallow(error, "the privileged installer printed a non-JSON line");
          }
        }
        if (!installed)
          throw new HubInstallError(
            "The protected install did not name the installed copy",
          );
        return installed;
      },
    );
    console.log(
      `  ok  programs installed at ${dir}\n  ok  accounts, services and private boundary ready`,
    );
    if (result !== undefined)
      console.log(`Dashboard: ${result.dashboardOrigin}`);
    console.log(
      `Programs: ${dir}\nHarness trust key: ${join(dir, "harness/release.pub")}`,
    );
    return 0;
  });
