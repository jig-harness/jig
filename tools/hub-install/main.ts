import { join, resolve } from "node:path";
import { cli, strictOptions } from "../../lib/cli.ts";
import { isRecord } from "../../lib/record.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import { cleanupStagedAgents, collectAgentsJob } from "./answers.ts";
import { buildAndInstall } from "./build.ts";
import { INSTALL_ROOT } from "./install.ts";
import { layoutWith } from "./layout.ts";
import { checkMachine } from "./machine.ts";
import { HubInstallError } from "./staging.ts";

const USAGE =
  "usage: bun --no-env-file tools/hub-install/main.ts --key <private signing key path> [--repository owner/name] [--hub-token-file path] [--dispatcher-token-file path] [--publish-token-file path] [--agent name] [--agent-token-file path]";

interface PrivilegedOutput {
  readonly installed: string;
  readonly dashboardOrigin?: string;
}

function parsePrivilegedOutput(stdout: string): PrivilegedOutput {
  let installed = "";
  let dashboardOrigin: string | undefined;
  for (const line of stdout.trim().split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!isRecord(parsed)) continue;
      if (typeof parsed.installed === "string") installed = parsed.installed;
      if (typeof parsed.dashboardOrigin === "string")
        dashboardOrigin = parsed.dashboardOrigin;
    } catch (error) {
      swallow(error, "the privileged installer printed a non-JSON line");
    }
  }
  if (!installed)
    throw new HubInstallError(
      "The protected install did not name the installed copy",
    );
  return {
    installed,
    ...(dashboardOrigin === undefined ? {} : { dashboardOrigin }),
  };
}

async function runPrivilegedInstall(
  fd: number,
  commit: string,
  built: string | undefined,
): Promise<PrivilegedOutput> {
  const command = [
    "sudo",
    "--",
    process.execPath,
    "--no-env-file",
    "--no-install",
    join(import.meta.dir, "privileged.ts"),
    commit,
    built ?? "",
  ];
  const child = Bun.spawn(command, {
    cwd: "/",
    stdin: fd,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) {
    if (stderr.trim()) console.error(stderr.trim());
    throw new HubInstallError("The protected install did not complete");
  }
  return parsePrivilegedOutput(stdout);
}

async function runPrivilegedAgents(jobPath: string): Promise<void> {
  const child = Bun.spawn(
    [
      "sudo",
      "--",
      process.execPath,
      "--no-env-file",
      "--no-install",
      join(import.meta.dir, "agents-privileged.ts"),
      "--job",
      jobPath,
    ],
    {
      cwd: "/",
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  const exitCode = await child.exited;
  if (exitCode !== 0)
    throw new HubInstallError("The agents' setup did not complete");
}

async function main(): Promise<number> {
  const { values } = strictOptions(
    {
      options: {
        key: { type: "string" },
        repository: { type: "string" },
        "hub-token-file": { type: "string" },
        "dispatcher-token-file": { type: "string" },
        "publish-token-file": { type: "string" },
        agent: { type: "string" },
        "agent-token-file": { type: "string" },
      },
    },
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
      const output = await runPrivilegedInstall(fd, commit, built);
      if (output.dashboardOrigin !== undefined)
        result = { dashboardOrigin: output.dashboardOrigin };
      return output.installed;
    },
  );
  console.log(
    `  ok  programs installed at ${dir}\n  ok  accounts, services and private boundary ready`,
  );
  if (result !== undefined) console.log(`Dashboard: ${result.dashboardOrigin}`);
  console.log(
    `Programs: ${dir}\nHarness trust key: ${join(dir, "harness/release.pub")}`,
  );
  console.log("A new hub waits six minutes before it admits work.");
  console.log("The questions come meanwhile.");
  const collected = await collectAgentsJob({
    installed: dir,
    ...(values.repository === undefined
      ? {}
      : { repository: values.repository }),
    ...(values["hub-token-file"] === undefined
      ? {}
      : { hubRead: { file: values["hub-token-file"] } }),
    ...(values["dispatcher-token-file"] === undefined
      ? {}
      : { dispatcherRead: { file: values["dispatcher-token-file"] } }),
    ...(values["publish-token-file"] === undefined
      ? {}
      : { publish: { file: values["publish-token-file"] } }),
    ...(values.agent === undefined ? {} : { agent: values.agent }),
    ...(values["agent-token-file"] === undefined
      ? {}
      : { agentSignIn: { file: values["agent-token-file"] } }),
  });
  try {
    console.log(
      `  ok  three distinct tokens can read ${collected.job.repository.owner}/${collected.job.repository.name}`,
    );
    await runPrivilegedAgents(collected.jobPath);
    console.log(
      `  ok  ${collected.job.repository.owner}/${collected.job.repository.name} is bound and the agents' files are ready`,
    );
  } finally {
    cleanupStagedAgents(collected.stageDir);
  }
  return 0;
}

if (import.meta.main) cli(main);
