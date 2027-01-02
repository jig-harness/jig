// Scope: integration tests for privileged agents' setup during the hub's wait.
// Checks secret destinations, source binding with the running Hub's list shape,
// clone staging cleanup, foreign-binding refusal, and Codex sign-in validation.
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { requireUnshimmedGit } from "../../lib/test-helpers/unshimmed-git.ts";
import { parseHostConfig } from "../../packages/dispatcher/src/host/config.ts";
import { parseSettings } from "../../packages/dispatcher/src/publisher/settings.ts";
import { REFRESH_COMMAND } from "../../packages/harness/src/install-args.ts";
import type { InstallationRecord } from "../../packages/harness/src/record.ts";
import { shellQuote } from "../../plugin/shared/cli.ts";
import { CODEX_NAME } from "../../plugin/shared/agent-harness/codex.ts";
import { defaultHarness } from "../../plugin/shared/agent-harness/index.ts";
import { reportHarnessJobs, setupAgents } from "../hub-install/agents.ts";
import {
  type Ran,
  type Runner,
  type RunOptions,
  runCommand,
} from "../hub-install/commands.ts";
import type { AgentsJob } from "../hub-install/credentials.ts";
import {
  clonePathOf,
  DEFAULT_LAYOUT,
  type HubInstallLayout,
  pathsOf,
  STAGING_PREFIX,
} from "../hub-install/layout.ts";
import type { HubBindingRow } from "../hub-install/source.ts";
import { memoryScratchRoot } from "../design/memory-scratch.ts";
import { buildName } from "./harness/release.ts";

const REPO = {
  owner: "Example-Owner",
  ownerId: "9001",
  name: "Sample",
  repositoryId: "1001",
} as const;

interface RecordedCall {
  readonly command: readonly string[];
  readonly options: RunOptions;
}

let packageDir: string;
let installed: string;

function releaseScratch(): string {
  const memory = memoryScratchRoot();
  if (memory !== undefined) {
    const temp = tmpdir();
    const root = temp.startsWith(`${memory}/`) ? temp : memory;
    const dir = mkdtempSync(join(root, "jig-hub-agent-release-"));
    const probe = join(dir, "exec-probe");
    writeFileSync(probe, "", { mode: 0o700 });
    try {
      accessSync(probe, constants.X_OK);
      rmSync(probe);
      return dir;
    } catch {
      // Some containers mount this filesystem noexec.
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return mkdtempSync(join(tmpdir(), "jig-hub-agent-release-"));
}

beforeAll(() => {
  packageDir = releaseScratch();
  installed = join(packageDir, "a".repeat(40));
  const root = resolve(import.meta.dir, "../..");
  const plugin = join(installed, "plugin-package", "plugin");
  for (const dir of [".claude-plugin", "hooks"])
    mkdirSync(join(plugin, dir), { recursive: true, mode: 0o755 });
  for (const file of [
    ".claude-plugin/plugin.json",
    "hooks/codex-shim.ts",
    "hooks/turn-budget-guard.ts",
  ])
    copyFileSync(join(root, "plugin", file), join(plugin, file));
  const key = join(packageDir, "release.key");
  writeFileSync(
    key,
    generateKeyPairSync("ed25519").privateKey.export({
      format: "pem",
      type: "pkcs8",
    }),
    { mode: 0o600 },
  );
  expectSpawnExit(
    Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "--no-install",
        join(root, "tools/packages/harness/release.ts"),
        "--out",
        join(installed, "harness"),
        "--key",
        key,
        "--sequence",
        "1",
        "--tool",
        `claude-code=${plugin}`,
        "--tool",
        `codex=${plugin}`,
      ],
      {
        cwd: root,
        env: { HOME: packageDir, TMPDIR: packageDir },
        timeout: 55_000,
      },
    ),
    0,
    "build the signed harness release",
  );
}, 60_000);

afterAll(() => {
  if (packageDir !== undefined)
    rmSync(packageDir, { recursive: true, force: true });
});

function scratchLayout() {
  const dir = mkdtempSync(join(packageDir, "agent-home-"));
  chmodSync(dir, 0o700);
  const layout: HubInstallLayout = {
    ...DEFAULT_LAYOUT,
    installRoot: join(dir, "opt"),
    etcDir: join(dir, "etc"),
    hubHome: join(dir, "hub-home"),
    agentsHome: join(dir, "agents-home"),
    runDir: join(dir, "run"),
    systemdDir: join(dir, "systemd"),
    tmpfilesDir: join(dir, "tmpfiles"),
    lockFile: join(dir, "lock", "install.lock"),
    marker: join(dir, "etc", "hub-install"),
  };
  for (const path of [
    layout.etcDir,
    layout.systemdDir,
    layout.tmpfilesDir,
    join(dir, "lock"),
  ])
    mkdirSync(path, { recursive: true, mode: 0o755 });
  return { dir, layout, paths: pathsOf(layout) };
}

function scratchPrograms(dir: string, agents: readonly string[]) {
  const bin = join(dir, "tools with spaces");
  mkdirSync(bin, { mode: 0o700 });
  for (const tool of ["git", "gh", ...agents])
    writeFileSync(join(bin, tool), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  return { gitPath: join(bin, "git"), ghPath: join(bin, "gh"), bin };
}

function installationText(
  path: string,
  expectedTool: InstallationRecord["tools"][number]["id"],
): string {
  const text = readFileSync(path, "utf8");
  const record = JSON.parse(text) as InstallationRecord;
  expect(record.tools.map(({ id }) => id)).toEqual([expectedTool]);
  expect(record.dependencyDirs ?? []).toEqual([]);
  return text;
}

function currentAccounts(layout: HubInstallLayout) {
  const uid = process.getuid?.() ?? 0;
  const gid = process.getgid?.() ?? 0;
  return {
    uid,
    gid,
    accounts: {
      hub: { name: "jig-hub", uid, gid, home: layout.hubHome },
      agents: { name: "jig-agents", uid, gid, home: layout.agentsHome },
    },
  };
}

function checkPrintedGcCommand(
  output: string,
  clone: string,
  layout: HubInstallLayout,
  bin: string,
) {
  const gc = output
    .split("\n")
    .find(
      (line) =>
        line.startsWith("  cd ") && line.includes(" gc install --yes --repo "),
    );
  if (gc === undefined)
    throw new Error("No collection install command was printed");
  const source = join(layout.agentsHome, "repository");
  const cron = join(layout.agentsHome, "crontab");
  const scheduler = join(layout.agentsHome, "scheduler-bin");
  const timer = join(layout.agentsHome, ".config/systemd/user/jig-gc.timer");
  const machine = join(layout.agentsHome, ".jig", "jig.yaml");
  const machineText = () =>
    lstatSync(machine, { throwIfNoEntry: false }) === undefined
      ? undefined
      : readFileSync(machine, "utf8");
  const before = machineText();
  const git = requireUnshimmedGit();
  const { uid, gid } = currentAccounts(layout);
  const execution = {
    uid,
    gid,
    env: {
      HOME: layout.agentsHome,
      PATH: scheduler,
      XDG_RUNTIME_DIR: join(scheduler, "no-user-manager"),
    },
  };
  const gitRun = (cwd: string, ...args: string[]) =>
    expectSpawnExit(
      runCommand([git, ...args], { ...execution, cwd }),
      0,
      args.join(" "),
    );

  mkdirSync(source);
  mkdirSync(scheduler);
  gitRun(source, "init", "--initial-branch=main");
  gitRun(source, "config", "user.email", "test@example.invalid");
  gitRun(source, "config", "user.name", "Test");
  gitRun(
    source,
    "commit",
    "--allow-empty",
    "-m",
    "Repository without configuration",
  );
  rmSync(clone, { recursive: true, force: true });
  gitRun(source, "clone", source, clone);
  rmSync(join(bin, "git"));
  symlinkSync(git, join(bin, "git"));
  writeFileSync(
    join(scheduler, "crontab"),
    `#!/bin/sh
if [ "$1" = -l ]; then
  [ -f ${shellQuote(cron)} ] || { printf 'no crontab\n' >&2; exit 1; }
  /bin/cat ${shellQuote(cron)}
else /bin/cat > ${shellQuote(cron)}
fi
`,
    { mode: 0o700 },
  );
  // The printed command chooses the runtime directory. Stand in for both
  // schedulers so the test cannot change the actual account's jobs.
  writeFileSync(
    join(scheduler, "systemctl"),
    `#!/bin/sh
case "$*" in
  '--user show '*) printf 'LoadState=not-found\nUnitFileState=\nActiveState=inactive\n';;
  '--user daemon-reload'|'--user enable --now '*) ;;
  *) exit 1;;
esac
`,
    { mode: 0o700 },
  );

  const runPrinted = () =>
    runCommand(["/bin/sh", "-c", gc], { ...execution, cwd: "/" });
  const refused = runPrinted();
  expectSpawnExit(
    refused,
    1,
    "run the printed command without repository configuration",
  );
  expect(refused.stderr).toMatch(
    /git show:.*'\.config\/jig\.yaml' does not exist/,
  );
  expect(machineText()).toBe(before);
  expect(lstatSync(cron, { throwIfNoEntry: false })).toBeUndefined();
  expect(lstatSync(timer, { throwIfNoEntry: false })).toBeUndefined();

  mkdirSync(join(source, ".config"));
  writeFileSync(join(source, ".config", "jig.yaml"), "version: 1\n");
  gitRun(source, "add", ".config/jig.yaml");
  gitRun(source, "commit", "-m", "Declare repository configuration");
  expectSpawnExit(
    runPrinted(),
    0,
    "run the printed command with repository configuration",
  );
  expect(readFileSync(machine, "utf8")).toContain(clone);
  const scheduled = lstatSync(timer, { throwIfNoEntry: false })
    ? readFileSync(
        join(layout.agentsHome, ".config/systemd/user/jig-gc.service"),
        "utf8",
      )
    : readFileSync(cron, "utf8");
  expect(scheduled).toContain("--scheduled");
  expect(scheduled).toContain(`PATH=${bin}:${scheduler}`);
  expect(output).toContain(
    "The repository must have .config/jig.yaml committed on its default branch first.",
  );
}

function codexAuthJson(expSeconds: number): string {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString(
    "base64url",
  );
  const payload = Buffer.from(JSON.stringify({ exp: expSeconds })).toString(
    "base64url",
  );
  return `${JSON.stringify({
    tokens: {
      access_token: `${header}.${payload}.sig`,
      account_id: "acct-123",
    },
  })}\n`;
}

function futureCodexAuth(): string {
  return codexAuthJson(Math.floor(Date.now() / 1000) + 7200);
}

interface RunnerHarnessOptions {
  readonly agentsHome: string;
  readonly codexHome: string;
  readonly bin: string;
  readonly initialRows?: readonly HubBindingRow[];
  readonly codexAuthText?: () => string;
  readonly codexStatusCode?: () => number;
}

function createRunnerHarness(config: RunnerHarnessOptions) {
  const calls: RecordedCall[] = [];
  const installs: Ran[] = [];
  let rows: readonly HubBindingRow[] = config.initialRows ?? [
    { source: "example-owner/sample", state: "not-bound", bindings: "hub" },
  ];
  let restarts = 0;
  let binds = 0;
  let logins = 0;
  let statusChecks = 0;
  let cloneOrigin = "";
  const cloneUrls = new Map<string, string>();

  const handleBindSource = (command: readonly string[]): Ran => {
    if (command.includes("list"))
      return { exitCode: 0, stdout: `${JSON.stringify(rows)}\n`, stderr: "" };
    if (command.includes("bind")) {
      binds += 1;
      rows = [
        { source: "example-owner/sample", state: "served", bindings: "hub" },
      ];
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    return {
      exitCode: 1,
      stdout: "",
      stderr: `unexpected: ${command.join(" ")}`,
    };
  };

  const handleGh = (command: readonly string[], options: RunOptions): Ran => {
    if (command[1] === "auth" && command[2] === "login") {
      const ghDir = join(options.env?.XDG_CONFIG_HOME ?? "", "gh");
      mkdirSync(ghDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(ghDir, "hosts.yml"), "github.com:\n", { mode: 0o600 });
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (command[1] === "auth" && command[2] === "setup-git")
      return { exitCode: 0, stdout: "", stderr: "" };
    return {
      exitCode: 1,
      stdout: "",
      stderr: `unexpected: ${command.join(" ")}`,
    };
  };

  const handleGit = (command: readonly string[]): Ran => {
    if (command[1] === "-C") {
      const clone = command[2] ?? "";
      return {
        exitCode: 0,
        stdout: `${cloneUrls.get(clone) ?? cloneOrigin}\n`,
        stderr: "",
      };
    }
    if (command[1] === "clone") {
      const url = command[4] ?? "";
      const target = command[5] ?? "";
      mkdirSync(join(target, ".git"), { recursive: true, mode: 0o700 });
      cloneUrls.set(target, url);
      cloneOrigin = url;
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    return {
      exitCode: 1,
      stdout: "",
      stderr: `unexpected: ${command.join(" ")}`,
    };
  };

  const handleCodex = (
    command: readonly string[],
    options: RunOptions,
  ): Ran | undefined => {
    if (command[1] === "login" && command[2] === "status") {
      statusChecks += 1;
      const exitCode = config.codexStatusCode?.() ?? 0;
      return {
        exitCode,
        stdout: exitCode === 0 ? "Logged in using ChatGPT\n" : "",
        stderr: "",
      };
    }
    if (command[1] === "login" && command[2] === "--device-auth") {
      logins += 1;
      expect(options.env?.CODEX_HOME).toBe(config.codexHome);
      mkdirSync(config.codexHome, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(config.codexHome, "auth.json"),
        config.codexAuthText?.() ?? futureCodexAuth(),
        { mode: 0o600 },
      );
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    return undefined;
  };

  const runner: Runner = (command, options = {}) => {
    calls.push({ command: [...command], options });
    if (command[0] === "systemctl" && command[1] === "restart") {
      restarts += 1;
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    if (command.includes("bind-source")) return handleBindSource(command);
    if (command[0] === join(config.bin, "gh"))
      return handleGh(command, options);
    if (command[0] === join(config.bin, "git")) return handleGit(command);
    if (command[0] === "/usr/bin/head") return runCommand(command, options);
    const codex = handleCodex(command, options);
    if (codex !== undefined) return codex;
    if (
      command[0] === join(installed, "harness", buildName()) &&
      (command[1] === "install" || command[1] === REFRESH_COMMAND)
    ) {
      // Only fixture programs can be found on PATH. The runtime directory is
      // private too, so no search can reach the real user's scheduler.
      expect(options.env?.HOME).toBe(config.agentsHome);
      const result = runCommand(command, {
        ...options,
        env: {
          HOME: config.agentsHome,
          PATH: config.bin,
          TMPDIR: config.bin,
          XDG_RUNTIME_DIR: join(config.bin, "no-user-manager"),
        },
      });
      if (command[1] === REFRESH_COMMAND) return result;
      expectSpawnExit(result, 0, "install the signed harness");
      expect(options.env?.XDG_RUNTIME_DIR).toBe(`/run/user/${options.uid}`);
      const cwd = options.cwd;
      if (cwd === undefined)
        throw new Error("The harness needs a working directory");
      expect(lstatSync(cwd).mode & 0o022).toBe(0);
      installs.push(result);
      return result;
    }
    return {
      exitCode: 1,
      stdout: "",
      stderr: `unexpected: ${command.join(" ")}`,
    };
  };

  return {
    runner,
    calls,
    installs,
    counts: () => ({ restarts, binds, logins, statusChecks }),
  };
}

const CLAUDE_CASES = [
  ["Claude Code alone", ["claude"]],
  ["Claude Code with both tools present", ["claude", "codex"]],
] as const;

test.each(CLAUDE_CASES)("%s installs and resumes", async (_label, agents) => {
  const { dir, layout, paths } = scratchLayout();
  const feed = createServer((_request, response) => {
    response.writeHead(200);
    response.end("ready");
  });
  mkdirSync(layout.runDir, { mode: 0o700 });
  await new Promise<void>((resolve) => feed.listen(paths.feedSocket, resolve));
  try {
    const { uid, gid, accounts } = currentAccounts(layout);
    const tokens = {
      hubRead: "hub-read-secret",
      dispatcherRead: "dispatcher-read-secret",
      publish: "publish-secret",
      agent: "agent-signin-secret",
    };
    writeFileSync(
      paths.hubConfig,
      JSON.stringify({ instanceId: "hub", generation: 1 }),
    );
    mkdirSync(paths.clonesDir, { recursive: true, mode: 0o700 });
    const leftoverClone = join(
      paths.clonesDir,
      `${STAGING_PREFIX}abcdef012345`,
    );
    mkdirSync(join(leftoverClone, ".git"), { recursive: true, mode: 0o700 });
    writeFileSync(join(leftoverClone, ".git", "HEAD"), "ref: refs/heads/main");

    const stageDir = join(dir, "stage");
    mkdirSync(stageDir, { mode: 0o700 });
    const secretFiles = {
      hubRead: join(dir, "hub.token"),
      dispatcherRead: join(dir, "dispatcher.token"),
      publish: join(dir, "publish.token"),
      agent: join(dir, "agent.token"),
    };
    for (const [name, token] of Object.entries(tokens))
      writeFileSync(
        secretFiles[name as keyof typeof secretFiles],
        `${token}\n`,
        { mode: 0o600 },
      );
    const job: AgentsJob = {
      schema: "jig-hub-install-agents/v1",
      installed,
      repository: REPO,
      tokens: {
        hubRead: { path: secretFiles.hubRead, staged: false },
        dispatcherRead: { path: secretFiles.dispatcherRead, staged: false },
        publish: { path: secretFiles.publish, staged: false },
      },
      agent: defaultHarness().name,
      agentSignIn: { path: secretFiles.agent, staged: false },
      stageDir,
      installerUid: uid,
      installerGid: gid,
    };
    const programs = scratchPrograms(dir, agents);
    const harness = createRunnerHarness({
      agentsHome: layout.agentsHome,
      codexHome: paths.codexHome,
      bin: programs.bin,
    });
    const options = {
      job,
      layout,
      accounts,
      runner: harness.runner,
      agentProgram: join(programs.bin, "claude"),
      gitPath: programs.gitPath,
      ghPath: programs.ghPath,
      bun: process.execPath,
      waitMs: 2_000,
    };
    using log = spyOn(console, "log").mockImplementation(() => undefined);
    using error = spyOn(console, "error").mockImplementation(() => undefined);
    const first = await setupAgents(options);
    const record = installationText(paths.harnessInstallation, "claude-code");
    const output = [...log.mock.calls, ...error.mock.calls].flat().join("\n");
    if (process.platform === "linux") {
      expect(output).toContain("no user systemd manager or crontab found");
      expect(output).toContain("jig-gc job: failed");
      expect(output).toContain("jig-clients job: failed");
      expect(output).toContain(
        "The dispatcher still cleans up eligible attempt folders",
      );
      const gc = output
        .split("\n")
        .find((line) => line.includes(" gc install --yes --repo "));
      expect(gc).toBeDefined();
      expect(gc).toContain(first.clone);
    }
    expect(output).toContain(
      "applies to every repository using this machine's agents",
    );
    if (process.platform === "linux")
      expect(harness.installs[0]?.stderr).toContain("crontab is not on PATH");
    expect(first.sourceChanged).toBe(true);
    expect(first.sourceBound).toBe(true);
    expect(harness.counts().restarts).toBe(1);
    expect(harness.counts().binds).toBe(1);
    expect(lstatSync(leftoverClone, { throwIfNoEntry: false })).toBeUndefined();
    expect(first.clone).toBe(clonePathOf(layout, REPO));

    const hubConfig = JSON.parse(readFileSync(paths.hubConfig, "utf8")) as {
      sources: { github: { repositories: unknown[]; tokenFile: string } };
    };
    expect(hubConfig.sources.github.tokenFile).toBe(paths.hubReadToken);
    expect(hubConfig.sources.github.repositories).toEqual([REPO]);
    for (const [path, token] of [
      [paths.hubReadToken, tokens.hubRead],
      [paths.dispatcherReadToken, tokens.dispatcherRead],
      [paths.publishToken, tokens.publish],
    ] as const) {
      const stat = lstatSync(path);
      expect(stat.mode & 0o777).toBe(0o600);
      expect(stat.uid).toBe(uid);
      expect(readFileSync(path, "utf8").trim()).toBe(token);
    }
    expect(readFileSync(paths.agentEnv, "utf8")).toBe(
      `CLAUDE_CODE_OAUTH_TOKEN=${tokens.agent}\n`,
    );
    expect(lstatSync(paths.agentEnv).mode & 0o777).toBe(0o600);
    const host = parseHostConfig(
      JSON.parse(readFileSync(paths.hostConfig, "utf8")),
    );
    expect(host.repositories).toEqual({ "example-owner/sample": first.clone });
    expect(host.runners[0]).toMatchObject({
      name: defaultHarness().name,
      kind: defaultHarness().name,
      slots: 1,
    });
    const publisher = parseSettings(
      readFileSync(paths.publisherConfig, "utf8"),
    );
    expect(publisher.repositories).toEqual(["example-owner/sample"]);
    expect(publisher.tokenFiles).toEqual({
      "example-owner": paths.publishToken,
    });
    expect(lstatSync(paths.hostConfig).mode & 0o777).toBe(0o600);
    expect(lstatSync(paths.publisherConfig).mode & 0o777).toBe(0o600);

    for (const call of harness.calls) {
      const joined = call.command.join(" ");
      for (const secret of Object.values(tokens)) {
        expect(joined).not.toContain(secret);
        if (call.command[0] !== programs.ghPath || call.command[2] !== "login")
          expect(call.options.input ?? "").not.toContain(secret);
      }
      expect(call.options.input ?? "").not.toContain(tokens.hubRead);
      expect(call.options.input ?? "").not.toContain(tokens.publish);
      expect(call.options.input ?? "").not.toContain(tokens.agent);
    }
    const ghLogin = harness.calls.find(
      (call) =>
        call.command[0] === programs.ghPath && call.command[2] === "login",
    );
    expect(ghLogin?.options.input).toBe(`${tokens.dispatcherRead}\n`);

    if (agents.length === 1) {
      const printed = output
        .split("\n")
        .find(
          (line) =>
            line.startsWith("  cd ") && line.includes("--dependencies="),
        );
      if (printed === undefined)
        throw new Error("No dependency install command was printed");
      const install = harness.calls.find(
        ({ command }) => command[1] === "install",
      );
      if (install === undefined)
        throw new Error("The harness was never installed");
      const argumentsAsPrinted = [...install.command, "--dependencies=<name>"]
        .map(shellQuote)
        .join(" ");
      expect(printed.endsWith(argumentsAsPrinted)).toBe(true);
      const child = runCommand(
        ["/bin/sh", "-c", printed.replace("<name>", "node_modules")],
        {
          cwd: "/",
          uid,
          gid,
          env: {
            HOME: layout.agentsHome,
            PATH: programs.bin,
            XDG_RUNTIME_DIR: join(programs.bin, "no-user-manager"),
          },
        },
      );
      expectSpawnExit(child, 0, "run the printed dependency install command");
      const withDependencies = JSON.parse(
        readFileSync(paths.harnessInstallation, "utf8"),
      ) as InstallationRecord;
      expect(withDependencies).toEqual({
        ...(JSON.parse(record) as InstallationRecord),
        dependencyDirs: ["node_modules"],
      });
    }
    log.mockClear();
    const second = await setupAgents(options);
    const repeat = log.mock.calls.flat().join("\n");
    // What the printed command allowed stays, and the harness is left alone.
    const [said, allowed] =
      agents.length === 1
        ? ["node_modules", ["node_modules"]]
        : ["none", undefined];
    expect(repeat).toContain(
      `it was not installed again. Allowed dependency directories: ${said}`,
    );
    expect(harness.installs).toHaveLength(1);
    const kept = JSON.parse(readFileSync(paths.harnessInstallation, "utf8"));
    expect(kept.dependencyDirs).toEqual(allowed);
    expect(second.sourceChanged).toBe(false);
    expect(second.sourceBound).toBe(true);
    expect(harness.counts().restarts).toBe(1);
    expect(harness.counts().binds).toBe(1);
    expect(second.clone).toBe(first.clone);

    // The harness refuses to start while others can write it.
    chmodSync(JSON.parse(record).harness.path, 0o775);
    await setupAgents(options);
    expect(harness.installs).toHaveLength(2);
    // What an install writes beside the harness comes back without one.
    const jig = join(layout.agentsHome, ".local/bin/jig");
    rmSync(jig);
    await setupAgents(options);
    expect(lstatSync(jig).isFile()).toBe(true);
    expect(harness.installs).toHaveLength(2);

    if (process.platform === "linux" && agents.length === 1)
      checkPrintedGcCommand(output, first.clone, layout, programs.bin);

    rmSync(first.clone, { recursive: true, force: true });
    const outside = join(dir, "outside-target");
    mkdirSync(outside);
    symlinkSync(outside, leftoverClone);
    await expect(setupAgents(options)).rejects.toThrow(
      "temporary clone directory",
    );
    expect(lstatSync(outside).isDirectory()).toBe(true);
  } finally {
    feed.closeAllConnections();
    feed.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("another hub's binding and a registry-managed owner are refused before binding", async () => {
  const { dir, layout, paths } = scratchLayout();
  try {
    const { uid, gid, accounts } = currentAccounts(layout);
    const stageDir = join(dir, "stage");
    mkdirSync(stageDir, { mode: 0o700 });
    const programs = scratchPrograms(dir, ["claude"]);
    const baseOptions = {
      installed,
      repository: REPO,
      tokens: {
        hubRead: "abc-one",
        dispatcherRead: "abc-two",
        publish: "abc-three",
      },
      agent: defaultHarness().name,
      agentSignIn: "abc-four",
      stageDir,
      installerUid: uid,
      installerGid: gid,
      layout,
      accounts,
      agentProgram: join(programs.bin, "claude"),
      gitPath: programs.gitPath,
      ghPath: programs.ghPath,
      waitMs: 2_000,
    };

    writeFileSync(
      paths.hubConfig,
      JSON.stringify({
        instanceId: "hub",
        generation: 1,
        sources: {
          registries: [{ forgeId: "github.com", ownerId: REPO.ownerId }],
        },
      }),
    );
    const registryHarness = createRunnerHarness({
      agentsHome: layout.agentsHome,
      codexHome: paths.codexHome,
      bin: programs.bin,
    });
    await expect(
      setupAgents({ ...baseOptions, runner: registryHarness.runner }),
    ).rejects.toThrow("registry-managed");
    expect(registryHarness.calls).toHaveLength(0);

    writeFileSync(
      paths.hubConfig,
      JSON.stringify({ instanceId: "hub", generation: 1 }),
    );
    const foreignHarness = createRunnerHarness({
      agentsHome: layout.agentsHome,
      bin: programs.bin,
      codexHome: paths.codexHome,
      initialRows: [
        {
          source: "example-owner/sample",
          state: "another-hub",
          bindings: "hub",
          otherHub: "other-hub",
        },
      ],
    });
    await expect(
      setupAgents({ ...baseOptions, runner: foreignHarness.runner }),
    ).rejects.toThrow("another-hub (other-hub)");
    expect(foreignHarness.counts().binds).toBe(0);

    const givingBackHarness = createRunnerHarness({
      agentsHome: layout.agentsHome,
      bin: programs.bin,
      codexHome: paths.codexHome,
      initialRows: [
        {
          source: "example-owner/sample",
          state: "giving-back",
          bindings: "hub",
        },
      ],
    });
    await expect(
      setupAgents({ ...baseOptions, runner: givingBackHarness.runner }),
    ).rejects.toThrow("giving-back");
    expect(givingBackHarness.counts().binds).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const CODEX_CASES = [
  ["Codex alone", ["codex"], false],
  ["Codex with both tools present", ["claude", "codex"], false],
  ["Codex with expired sign-in", ["codex"], true],
] as const;

test.each(CODEX_CASES)("%s signs in", async (_label, agents, expired) => {
  const { dir, layout, paths } = scratchLayout();
  try {
    const { uid, gid, accounts } = currentAccounts(layout);
    writeFileSync(
      paths.hubConfig,
      JSON.stringify({ instanceId: "hub", generation: 1 }),
    );
    mkdirSync(paths.codexHome, { recursive: true, mode: 0o700 });
    const auth = expired
      ? codexAuthJson(Math.floor(Date.now() / 1000) - 60)
      : "{}\n";
    writeFileSync(join(paths.codexHome, "auth.json"), auth, { mode: 0o600 });

    const stageDir = join(dir, "stage");
    mkdirSync(stageDir, { mode: 0o700 });
    let statusCode = 0;
    let nextAuthText = futureCodexAuth();
    const programs = scratchPrograms(dir, agents);
    const harness = createRunnerHarness({
      agentsHome: layout.agentsHome,
      bin: programs.bin,
      codexHome: paths.codexHome,
      codexAuthText: () => nextAuthText,
      codexStatusCode: () => statusCode,
    });
    const options = {
      installed,
      repository: REPO,
      tokens: {
        hubRead: "codex-hub-token",
        dispatcherRead: "codex-dispatch-token",
        publish: "codex-publish-token",
      },
      agent: CODEX_NAME,
      stageDir,
      installerUid: uid,
      installerGid: gid,
      layout,
      accounts,
      runner: harness.runner,
      agentProgram: join(programs.bin, "codex"),
      gitPath: programs.gitPath,
      ghPath: programs.ghPath,
      waitMs: 2_000,
    };

    using log = spyOn(console, "log").mockImplementation(() => undefined);
    using error = spyOn(console, "error").mockImplementation(() => undefined);
    const first = await setupAgents(options);
    const record = installationText(paths.harnessInstallation, "codex");
    if (process.platform === "linux") {
      const output = [...log.mock.calls, ...error.mock.calls].flat().join("\n");
      expect(output).toContain("jig-gc job: failed");
      expect(output).toContain("jig-clients job: failed");
    }
    expect(harness.counts().logins).toBe(1);
    expect(harness.counts().statusChecks).toBeGreaterThanOrEqual(1);
    expect(first.agent).toBe(CODEX_NAME);
    expect(lstatSync(join(paths.codexHome, "auth.json")).mode & 0o777).toBe(
      0o600,
    );
    expect(
      lstatSync(paths.agentEnv, { throwIfNoEntry: false }),
    ).toBeUndefined();
    const host = parseHostConfig(
      JSON.parse(readFileSync(paths.hostConfig, "utf8")),
    );
    expect(host.runners[0]).toMatchObject({
      kind: CODEX_NAME,
      signIn: paths.codexHome,
    });

    await setupAgents(options);
    expect(installationText(paths.harnessInstallation, "codex")).toBe(record);
    expect(harness.counts().logins).toBe(1);

    writeFileSync(join(paths.codexHome, "auth.json"), "{}\n", {
      mode: 0o600,
    });
    nextAuthText = "{}\n";
    await expect(setupAgents(options)).rejects.toThrow(
      "did not save a usable sign-in",
    );

    nextAuthText = futureCodexAuth();
    writeFileSync(join(paths.codexHome, "auth.json"), nextAuthText, {
      mode: 0o600,
    });
    statusCode = 1;
    await expect(setupAgents(options)).rejects.toThrow(
      "did not save a usable sign-in",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each([
  [
    "skipped (the job belongs to another Jig home)",
    "resolve which Jig home should own the job",
  ],
  [
    "unchanged (the job runs Jig)",
    "could not confirm a collection registration for this clone",
  ],
  [
    "refreshed (the job runs Jig)",
    "could not confirm a collection registration for this clone",
  ],
] as const)(
  "collection registration guidance for %s",
  (status, explanation) => {
    using log = spyOn(console, "log").mockImplementation(() => undefined);
    const ran = { exitCode: 0, stdout: `jig-gc job: ${status}\n`, stderr: "" };
    const command = "the printed gc command";
    reportHarnessJobs(ran, join(packageDir, "no-user-manager"), command, false);
    const output = log.mock.calls.flat().join("\n");
    expect(output).toContain(explanation);
    expect(output).toContain(command);
  },
);

test("an existing job for a registered clone needs no registration command", () => {
  using log = spyOn(console, "log").mockImplementation(() => undefined);
  const ran = {
    exitCode: 0,
    stdout: "jig-gc job: unchanged (the job runs Jig)\n",
    stderr: "",
  };
  reportHarnessJobs(
    ran,
    join(packageDir, "no-user-manager"),
    "the printed gc command",
    true,
  );
  expect(log.mock.calls.flat().join("\n")).not.toContain(
    "the printed gc command",
  );
});
