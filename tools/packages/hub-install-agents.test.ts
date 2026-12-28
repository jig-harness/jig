// Scope: integration tests for privileged agents' setup during the hub's wait.
// Checks secret destinations, source binding with the running Hub's list shape,
// clone staging cleanup, foreign-binding refusal, and Codex sign-in validation.
import { expect, test } from "bun:test";
import {
  chmodSync,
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
import { join } from "node:path";
import { parseHostConfig } from "../../packages/dispatcher/src/host/config.ts";
import { parseSettings } from "../../packages/dispatcher/src/publisher/settings.ts";
import { CODEX_NAME } from "../../plugin/shared/agent-harness/codex.ts";
import { defaultHarness } from "../../plugin/shared/agent-harness/index.ts";
import { setupAgents } from "../hub-install/agents.ts";
import type { Ran, Runner, RunOptions } from "../hub-install/commands.ts";
import type { AgentsJob } from "../hub-install/credentials.ts";
import {
  clonePathOf,
  DEFAULT_LAYOUT,
  type HubInstallLayout,
  pathsOf,
  STAGING_PREFIX,
} from "../hub-install/layout.ts";
import type { HubBindingRow } from "../hub-install/source.ts";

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

function scratchLayout() {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-agents-"));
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

function installedFixture(layout: HubInstallLayout) {
  const installed = join(layout.installRoot, "a".repeat(40));
  mkdirSync(join(installed, "harness"), { recursive: true, mode: 0o755 });
  writeFileSync(join(installed, "harness", "manifest.json"), "{}\n", {
    mode: 0o644,
  });
  writeFileSync(
    join(installed, "harness", `jig-${process.platform}-${process.arch}`),
    "harness program\n",
    { mode: 0o755 },
  );
  mkdirSync(join(installed, "plugin-package", "plugin"), {
    recursive: true,
    mode: 0o755,
  });
  return installed;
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
  readonly codexHome: string;
  readonly initialRows?: readonly HubBindingRow[];
  readonly codexAuthText?: () => string;
  readonly codexStatusCode?: () => number;
}

function createRunnerHarness(config: RunnerHarnessOptions) {
  const calls: RecordedCall[] = [];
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
    if (command[0] === "/usr/bin/gh") return handleGh(command, options);
    if (command[0] === "/usr/bin/git") return handleGit(command);
    const codex = handleCodex(command, options);
    if (codex !== undefined) return codex;
    if (command[1] === "install")
      return { exitCode: 0, stdout: "", stderr: "" };
    return {
      exitCode: 1,
      stdout: "",
      stderr: `unexpected: ${command.join(" ")}`,
    };
  };

  return {
    runner,
    calls,
    counts: () => ({ restarts, binds, logins, statusChecks }),
  };
}

test("setup installs private destinations, binds once, cleans interrupted clone staging and resumes safely", async () => {
  const { dir, layout, paths } = scratchLayout();
  const feed = createServer((_request, response) => {
    response.writeHead(200);
    response.end("ready");
  });
  mkdirSync(layout.runDir, { mode: 0o700 });
  await new Promise<void>((resolve) => feed.listen(paths.feedSocket, resolve));
  try {
    const installed = installedFixture(layout);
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
    const harness = createRunnerHarness({ codexHome: paths.codexHome });
    const options = {
      job,
      layout,
      accounts,
      runner: harness.runner,
      agentProgram: join(dir, "agent-program"),
      gitPath: "/usr/bin/git",
      ghPath: "/usr/bin/gh",
      bun: process.execPath,
      waitMs: 2_000,
    };
    const first = await setupAgents(options);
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
        if (call.command[0] !== "/usr/bin/gh" || call.command[2] !== "login")
          expect(call.options.input ?? "").not.toContain(secret);
      }
      expect(call.options.input ?? "").not.toContain(tokens.hubRead);
      expect(call.options.input ?? "").not.toContain(tokens.publish);
      expect(call.options.input ?? "").not.toContain(tokens.agent);
    }
    const ghLogin = harness.calls.find(
      (call) =>
        call.command[0] === "/usr/bin/gh" && call.command[2] === "login",
    );
    expect(ghLogin?.options.input).toBe(`${tokens.dispatcherRead}\n`);

    const second = await setupAgents(options);
    expect(second.sourceChanged).toBe(false);
    expect(second.sourceBound).toBe(true);
    expect(harness.counts().restarts).toBe(1);
    expect(harness.counts().binds).toBe(1);
    expect(second.clone).toBe(first.clone);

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
    const installed = installedFixture(layout);
    const { uid, gid, accounts } = currentAccounts(layout);
    const stageDir = join(dir, "stage");
    mkdirSync(stageDir, { mode: 0o700 });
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
      agentProgram: join(dir, "agent-program"),
      gitPath: "/usr/bin/git",
      ghPath: "/usr/bin/gh",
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
    const registryHarness = createRunnerHarness({ codexHome: paths.codexHome });
    await expect(
      setupAgents({ ...baseOptions, runner: registryHarness.runner }),
    ).rejects.toThrow("registry-managed");
    expect(registryHarness.calls).toHaveLength(0);

    writeFileSync(
      paths.hubConfig,
      JSON.stringify({ instanceId: "hub", generation: 1 }),
    );
    const foreignHarness = createRunnerHarness({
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

test("Codex setup validates auth.json and login status, reauthenticates invalid state and records Codex home", async () => {
  const { dir, layout, paths } = scratchLayout();
  try {
    const installed = installedFixture(layout);
    const { uid, gid, accounts } = currentAccounts(layout);
    writeFileSync(
      paths.hubConfig,
      JSON.stringify({ instanceId: "hub", generation: 1 }),
    );
    mkdirSync(paths.codexHome, { recursive: true, mode: 0o700 });
    writeFileSync(join(paths.codexHome, "auth.json"), "{}\n", { mode: 0o600 });

    const stageDir = join(dir, "stage");
    mkdirSync(stageDir, { mode: 0o700 });
    let statusCode = 0;
    let nextAuthText = futureCodexAuth();
    const harness = createRunnerHarness({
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
      agentProgram: join(dir, "codex-program"),
      gitPath: "/usr/bin/git",
      ghPath: "/usr/bin/gh",
      waitMs: 2_000,
    };

    const first = await setupAgents(options);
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
    expect(harness.counts().logins).toBe(1);

    const expired = Math.floor(Date.now() / 1000) - 60;
    writeFileSync(join(paths.codexHome, "auth.json"), codexAuthJson(expired), {
      mode: 0o600,
    });
    await setupAgents(options);
    expect(harness.counts().logins).toBe(2);

    writeFileSync(join(paths.codexHome, "auth.json"), "{}\n", { mode: 0o600 });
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
