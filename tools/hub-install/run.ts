import { join, resolve } from "node:path";
import { strictOptions } from "../../lib/cli.ts";
import { isRecord } from "../../lib/record.ts";
import { swallow } from "../../plugin/shared/errors.ts";
import { checkDashboardLogin, confirmDashboardLogin } from "./access-answer.ts";
import {
  cleanupStagedAgents,
  chooseRepository,
  type CollectAgentsOptions,
  collectAgentsJob,
  prompterFor,
} from "./answers.ts";
import { buildAndInstall } from "./build.ts";
import { readCompanySignIn } from "./company-sign-in.ts";
import { defaultStageDirectory, ensureStageDirectory } from "./credentials.ts";
import { INSTALL_ROOT } from "./install.ts";
import { confirmJoin } from "./join-answer.ts";
import { type HubInstallLayout, layoutWith, pathsOf } from "./layout.ts";
import { checkMachine, type MachineReport } from "./machine.ts";
import {
  describeSaved,
  isComplete,
  parseSavedReport,
  repositoryOfHub,
  type SavedReport,
} from "./saved.ts";
import { HubInstallError } from "./staging.ts";

const USAGE =
  "usage: bun --no-env-file tools/hub-install/main.ts --key <private signing key path> [--oidc-file path] [--repository owner/name] [--hub-token-file path] [--dispatcher-token-file path] [--publish-token-file path] [--agent name] [--agent-token-file path] [--dashboard-login name] [--join owner/name]";

interface PrivilegedOutput {
  readonly installed: string;
  readonly dashboardOrigin?: string;
}

export interface MainOptions {
  readonly key?: string;
  readonly "oidc-file"?: string;
  readonly repository?: string;
  readonly "hub-token-file"?: string;
  readonly "dispatcher-token-file"?: string;
  readonly "publish-token-file"?: string;
  readonly agent?: string;
  readonly "agent-token-file"?: string;
  readonly "dashboard-login"?: string;
  readonly join?: string;
}

function sudoCommand(script: string, args: readonly string[]): string[] {
  return [
    "sudo",
    "--",
    process.execPath,
    "--no-env-file",
    "--no-install",
    join(import.meta.dir, script),
    ...args,
  ];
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
  oidcFile: string | undefined,
): Promise<PrivilegedOutput> {
  const proc = Bun.spawn(
    sudoCommand("privileged.ts", [commit, built ?? "", oidcFile ?? ""]),
    {
      cwd: "/",
      stdin: fd,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const out = Bun.readableStreamToText(proc.stdout);
  const err = Bun.readableStreamToText(proc.stderr);
  const code = await proc.exited;
  if (code !== 0) {
    const detail = (await err).trim();
    if (detail) console.error(detail);
    throw new HubInstallError("The protected install did not complete");
  }
  return parsePrivilegedOutput(await out);
}

/** One root step that speaks to the person itself. */
async function runPrivilegedStep(
  script: string,
  args: readonly string[],
  failure: string,
): Promise<void> {
  const proc = Bun.spawn(sudoCommand(script, args), {
    cwd: "/",
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  if ((await proc.exited) !== 0) throw new HubInstallError(failure);
}

/** What an earlier run saved. The root step prints states and never a value. */
async function lookAtSaved(
  installed: string,
  repository: string,
): Promise<SavedReport> {
  const args = [`--installed=${installed}`, `--repository=${repository}`];
  const proc = Bun.spawn(sudoCommand("saved-privileged.ts", args), {
    cwd: "/",
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  const report = await Bun.readableStreamToText(proc.stdout);
  if ((await proc.exited) !== 0)
    throw new HubInstallError(
      "The installer stopped before the agents' setup. Correct what it names, and run the same command again",
    );
  return parseSavedReport(report);
}

function collectOptionsFrom(
  installed: string,
  values: MainOptions,
  availableAgents: readonly string[] | undefined,
): CollectAgentsOptions {
  return {
    installed,
    ...(availableAgents === undefined ? {} : { availableAgents }),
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
  };
}

/** The steps that need root, and where the Hub's files are. */
export interface RootSteps {
  readonly layout: HubInstallLayout;
  readonly look: typeof lookAtSaved;
  readonly run: typeof runPrivilegedStep;
}

const throughSudo: RootSteps = {
  layout: layoutWith({}),
  look: lookAtSaved,
  run: runPrivilegedStep,
};

export async function runAgentsPhase(
  installed: string,
  values: MainOptions,
  { agents, tailscale }: Pick<MachineReport, "agents" | "tailscale">,
  steps: RootSteps = throughSudo,
): Promise<void> {
  // A killed run left its staged tokens, and this one may stop before it asks.
  const stageDir = defaultStageDirectory();
  ensureStageDirectory(stageDir);
  cleanupStagedAgents(stageDir);
  const ofHub = repositoryOfHub(pathsOf(steps.layout));
  if (ofHub === undefined) {
    console.log("A new hub waits six minutes before it admits work.");
    console.log("The questions come meanwhile.");
  }
  const repository = await chooseRepository(
    values.repository,
    ofHub,
    prompterFor({}),
  );
  const saved = await steps.look(installed, repository);
  for (const line of describeSaved(saved)) console.log(line);
  if (isComplete(saved))
    console.log("Nothing is missing, so there is no question.");
  const collected = await collectAgentsJob({
    ...collectOptionsFrom(installed, values, agents),
    repository,
    saved,
  });
  const repo = `${collected.job.repository.owner}/${collected.job.repository.name}`;
  let login: string | undefined;
  let joins = false;
  try {
    console.log(`  ok  three distinct tokens can reach ${repo}`);
    // Whoever the Hub has on record already is told so by the last step.
    if (!saved.isDashboardSettled || values["dashboard-login"] !== undefined)
      login = await confirmDashboardLogin({
        tailscale,
        installed,
        repository: repo,
        given: values["dashboard-login"],
        prompter: prompterFor({}),
      });
    // A machine that has a key here joins no second time, so the last step only
    // says how it stands at the Hub.
    if (!saved.isJoinSettled || values.join !== undefined)
      joins = await confirmJoin({
        installed,
        repository: repo,
        given: values.join,
        prompter: prompterFor({}),
      });
    await steps.run(
      "agents-privileged.ts",
      ["--job", collected.jobPath],
      "The agents' setup did not complete",
    );
    console.log(`  ok  ${repo} is bound and the agents' files are ready`);
  } finally {
    cleanupStagedAgents(collected.stageDir);
  }
  // It can wait for minutes, so the staged tokens are gone before it begins.
  await steps.run(
    "finish-privileged.ts",
    [
      `--installed=${installed}`,
      `--repository=${repo}`,
      ...(login === undefined ? [] : [`--dashboard-login=${login}`]),
      ...(joins ? [`--join=${repo}`] : []),
    ],
    "The last step did not complete. Unless a line above says otherwise, run the same command again",
  );
}

/** The options that say what the agents work on, and with what. */
const AGENT_OPTIONS = [
  "repository",
  "hub-token-file",
  "dispatcher-token-file",
  "publish-token-file",
  "agent",
  "agent-token-file",
  "dashboard-login",
  "join",
] as const satisfies readonly (keyof MainOptions)[];

const signInIsOn = (installed: string) => `Company sign-in is on. What is left:
  1. Delete your copy of the client secret. The hub has its own.
  2. Check the result, in this clone:
     sudo ${process.execPath} --no-env-file tools/hub-install/doctor.ts --installed ${installed}
  3. A new hub lets nobody sign in during its first six minutes.
  4. If this hub has no repository yet, run the installer again without --oidc-file. It asks for one, and company sign-in stays on.`;

/** What follows once the programs, accounts and services are there. Whoever
 * names only the sign-in's file came for that, and it is on already. */
export async function finishInstall(
  installed: string,
  values: MainOptions,
  agentsPhase: (installed: string, values: MainOptions) => Promise<void>,
): Promise<void> {
  const isForSignIn =
    values["oidc-file"] !== undefined &&
    AGENT_OPTIONS.every((name) => values[name] === undefined);
  if (isForSignIn) console.log(signInIsOn(installed));
  else await agentsPhase(installed, values);
}

export async function runInstaller(): Promise<number> {
  const { values } = strictOptions(
    {
      options: {
        key: { type: "string" },
        "oidc-file": { type: "string" },
        repository: { type: "string" },
        "hub-token-file": { type: "string" },
        "dispatcher-token-file": { type: "string" },
        "publish-token-file": { type: "string" },
        agent: { type: "string" },
        "agent-token-file": { type: "string" },
        "dashboard-login": { type: "string" },
        join: { type: "string" },
      },
    },
    USAGE,
  );
  if (!values.key) throw new HubInstallError(USAGE);
  // Else the end would say that company sign-in is on, and nothing turned it on.
  if (values["oidc-file"] === "")
    throw new HubInstallError("--oidc-file names no file");
  if (process.platform !== "linux")
    throw new HubInstallError("The hub installer requires Linux");
  if (process.getuid?.() === 0)
    throw new HubInstallError(
      "Run the installer as the checkout owner. It uses sudo for the copy.",
    );
  const layout = layoutWith({});
  console.log("Checking this machine before installation");
  const report = checkMachine({ layout, agent: values.agent });
  for (const check of report.checks) console.log(`  ok  ${check.detail}`);
  checkDashboardLogin(report.tailscale, values["dashboard-login"]);
  // The protected step reads the file again. Here a mistake in it costs no build.
  const oidcFile = values["oidc-file"] && resolve(values["oidc-file"]);
  if (oidcFile) {
    readCompanySignIn(
      oidcFile,
      pathsOf(layout),
      report.tailscale.dashboardOrigin,
    );
    console.log("  ok  the company sign-in settings are complete");
  }
  console.log("Building the programs from this clone");
  let dashboardOrigin: string | undefined;
  const dir = await buildAndInstall(
    resolve(import.meta.dir, "../.."),
    values.key,
    INSTALL_ROOT,
    async (fd, commit, built) => {
      const output = await runPrivilegedInstall(fd, commit, built, oidcFile);
      dashboardOrigin = output.dashboardOrigin;
      return output.installed;
    },
  );
  console.log(
    `  ok  programs installed at ${dir}\n  ok  accounts, services and private boundary ready`,
  );
  if (dashboardOrigin !== undefined)
    console.log(`Dashboard, from another device: ${dashboardOrigin}`);
  console.log(
    `Programs: ${dir}\nHarness trust key: ${join(dir, "harness/release.pub")}`,
  );
  await finishInstall(dir, values, (installed, options) =>
    runAgentsPhase(installed, options, report),
  );
  return 0;
}
