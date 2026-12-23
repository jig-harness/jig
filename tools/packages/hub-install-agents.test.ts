// Scope: source binding and agents' setup during the hub's wait. The pure
// checks cover credential separation and config merges; the setup checks run
// against a recorded runner and private scratch directories.
import { expect, test } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultHarness } from "../../plugin/shared/agent-harness/index.ts";
import { CODEX_NAME } from "../../plugin/shared/agent-harness/codex.ts";
import { parseHostConfig } from "../../packages/dispatcher/src/host/config.ts";
import { parseSettings } from "../../packages/dispatcher/src/publisher/settings.ts";
import { readSources } from "../../packages/hub/src/program/sources-config.ts";
import {
  cleanupStagedAgents,
  collectAgentsJob,
  type Prompter,
} from "../hub-install/answers.ts";
import {
  type AgentsJob,
  validateGithubTokens,
} from "../hub-install/credentials.ts";
import {
  DEFAULT_LAYOUT,
  type HubInstallLayout,
  pathsOf,
} from "../hub-install/layout.ts";
import {
  bindingState,
  parseBindingList,
  withGithubSource,
} from "../hub-install/source.ts";
import { setupAgents } from "../hub-install/agents.ts";
import type { Runner, RunOptions } from "../hub-install/commands.ts";

const REPO = {
  owner: "Example-Owner",
  ownerId: "9001",
  name: "Sample",
  repositoryId: "1001",
} as const;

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

test("the three GitHub tokens are checked separately and must differ", async () => {
  const calls: { url: string; authorization: string | null }[] = [];
  const fakeFetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    const authorization = headers.get("Authorization");
    calls.push({ url, authorization });
    const token = (authorization ?? "").replace(/^Bearer /, "");
    if (token === "invalid")
      return new Response(JSON.stringify({ message: "bad" }), { status: 401 });
    if (url.endsWith("/user"))
      return new Response(
        JSON.stringify({ login: `person-${token.slice(-1)}` }),
        { status: 200 },
      );
    if (url.endsWith("/repos/Example-Owner/Sample"))
      return new Response(
        JSON.stringify({
          id: 1001,
          name: "Sample",
          owner: { id: 9001, login: "Example-Owner" },
        }),
        { status: 200 },
      );
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  const tokens = {
    hubRead: "token-hub",
    dispatcherRead: "token-dispatch",
    publish: "token-publish",
  };
  const checked = await validateGithubTokens("Example-Owner/Sample", tokens, {
    fetch: fakeFetch,
  });
  expect(checked.repository).toEqual(REPO);
  expect(checked.logins).toEqual({
    hubRead: "person-b",
    dispatcherRead: "person-h",
    publish: "person-h",
  });
  expect(calls.filter((call) => call.url.endsWith("/user"))).toHaveLength(3);
  expect(
    calls.filter((call) => call.url.endsWith("/repos/Example-Owner/Sample")),
  ).toHaveLength(3);
  expect(new Set(calls.map((call) => call.authorization)).size).toBe(3);

  const before = calls.length;
  await expect(
    validateGithubTokens(
      "Example-Owner/Sample",
      { ...tokens, publish: tokens.hubRead },
      { fetch: fakeFetch },
    ),
  ).rejects.toThrow("must be different");
  expect(calls.length).toBe(before);

  await expect(
    validateGithubTokens(
      "Example-Owner/Sample",
      { ...tokens, dispatcherRead: "invalid" },
      { fetch: fakeFetch },
    ),
  ).rejects.toThrow("dispatcher read token cannot read GitHub");
});

test("hub.json gains one repository and refuses registry-managed or foreign sources", () => {
  const { dir, paths } = scratchLayout();
  try {
    const existing = {
      instanceId: "hub",
      generation: 1,
      otherSetting: { kept: true },
    };
    const added = withGithubSource(existing, REPO, paths);
    expect(added.changed).toBe(true);
    expect((added.document as { otherSetting: unknown }).otherSetting).toEqual({
      kept: true,
    });
    const sources = (added.document as { sources: Record<string, unknown> })
      .sources;
    expect(sources.github).toEqual({
      tokenFile: paths.hubReadToken,
      repositories: [REPO],
      webhookSecretFiles: [paths.webhookSecret],
      callsPerHour: 1200,
    });
    expect(() => readSources(sources)).not.toThrow();

    const again = withGithubSource(added.document, REPO, paths);
    expect(again.changed).toBe(false);
    expect(again.document).toEqual(added.document);

    expect(() =>
      withGithubSource(
        {
          ...existing,
          sources: {
            registries: [{ forgeId: "github.com", ownerId: "9001" }],
          },
        },
        REPO,
        paths,
      ),
    ).toThrow("registry-managed");
    expect(() =>
      withGithubSource(
        {
          ...existing,
          sources: {
            github: {
              tokenFile: "/var/lib/other/github-token",
              repositories: [],
            },
          },
        },
        REPO,
        paths,
      ),
    ).toThrow("another token file");
    expect(() =>
      withGithubSource(
        {
          ...existing,
          sources: {
            github: {
              tokenFile: paths.hubReadToken,
              callsPerHour: 1200,
              webhookSecretFiles: [paths.webhookSecret],
              repositories: [
                {
                  owner: "Example-Owner",
                  ownerId: "9001",
                  name: "Sample",
                  repositoryId: "2002",
                },
              ],
            },
          },
        },
        REPO,
        paths,
      ),
    ).toThrow("another repository");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("binding list rows tell this hub's binding from another's", () => {
  const list = parseBindingList(
    `${JSON.stringify({
      instanceId: "hub",
      github: [
        {
          repository: "example-owner/sample",
          repositoryId: "1001",
          mode: "managed",
          pinnedInstanceId: "hub",
          authorityGeneration: 1,
          boundToThisHub: true,
        },
      ],
      linear: [],
    })}\n`,
  );
  expect(bindingState(list, REPO, "hub")).toBe("bound");
  expect(bindingState(list, REPO, "other")).toBe("another");
  expect(bindingState({ instanceId: "hub", github: [] }, REPO, "hub")).toBe(
    "unbound",
  );
  expect(
    bindingState(
      {
        github: [
          {
            repository: "example-owner/sample",
            repositoryId: "1001",
            mode: "managed",
            pinnedInstanceId: "other",
            boundToThisHub: false,
          },
        ],
      },
      REPO,
      "hub",
    ),
  ).toBe("another");
});

test("answers are staged privately and only their paths reach the job file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-answers-"));
  try {
    chmodSync(dir, 0o700);
    const stageDir = join(dir, "runtime");
    mkdirSync(stageDir, { mode: 0o700 });
    const callerFile = join(dir, "caller-token");
    writeFileSync(callerFile, "caller-secret\n", { mode: 0o600 });
    const tokens = {
      hubRead: "hub-secret-token",
      dispatcherRead: "dispatch-secret-token",
      publish: "publish-secret-token",
      agent: "agent-secret-token",
    };
    const prompter: Prompter = {
      async ask() {
        return "";
      },
      async secret(question) {
        if (question.includes("Hub read")) return tokens.hubRead;
        if (question.includes("Dispatcher read")) return tokens.dispatcherRead;
        if (question.includes("Publishing")) return tokens.publish;
        return tokens.agent;
      },
    };
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/user"))
        return new Response(JSON.stringify({ login: "person" }), {
          status: 200,
        });
      return new Response(
        JSON.stringify({
          id: 1001,
          name: "Sample",
          owner: { id: 9001, login: "Example-Owner" },
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    const collected = await collectAgentsJob({
      installed: join(dir, "a".repeat(40)),
      repository: "Example-Owner/Sample",
      hubRead: { file: callerFile },
      dispatcherRead: { token: tokens.dispatcherRead },
      publish: { token: tokens.publish },
      agent: defaultHarness().name,
      agentSignIn: { token: tokens.agent },
      stageDir,
      prompter,
      fetch: fakeFetch,
    });
    const jobText = readFileSync(collected.jobPath, "utf8");
    for (const secret of Object.values(tokens))
      expect(jobText).not.toContain(secret);
    expect(jobText).toContain(callerFile);
    expect(collected.job.tokens.hubRead).toEqual({
      path: callerFile,
      staged: false,
    });
    for (const source of [
      collected.job.tokens.dispatcherRead,
      collected.job.tokens.publish,
      collected.job.agentSignIn,
    ]) {
      if (source === undefined) throw new Error("missing staged source");
      expect(source.staged).toBe(true);
      const stat = lstatSync(source.path);
      expect(stat.mode & 0o777).toBe(0o600);
      expect(stat.uid).toBe(process.getuid?.() ?? 0);
    }
    expect(lstatSync(collected.jobPath).mode & 0o777).toBe(0o600);
    const staged = [
      collected.job.tokens.dispatcherRead.path,
      collected.job.tokens.publish.path,
      collected.job.agentSignIn?.path ?? "",
    ];
    cleanupStagedAgents(stageDir);
    expect(lstatSync(callerFile).isFile()).toBe(true);
    expect(readFileSync(callerFile, "utf8")).toBe("caller-secret\n");
    for (const path of staged)
      expect(lstatSync(path, { throwIfNoEntry: false })).toBeUndefined();
    expect(
      lstatSync(collected.jobPath, { throwIfNoEntry: false }),
    ).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface RecordedCall {
  readonly command: readonly string[];
  readonly options: RunOptions;
}

test("setup installs private destinations, binds once and resumes safely", async () => {
  const { dir, layout, paths } = scratchLayout();
  const feed = createServer((_request, response) => {
    response.writeHead(200);
    response.end("ready");
  });
  mkdirSync(layout.runDir, { mode: 0o700 });
  await new Promise<void>((resolve) => feed.listen(paths.feedSocket, resolve));
  try {
    const installed = installedFixture(layout);
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? 0;
    const accounts = {
      hub: { name: "jig-hub", uid, gid, home: layout.hubHome },
      agents: { name: "jig-agents", uid, gid, home: layout.agentsHome },
    };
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
        {
          mode: 0o600,
        },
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
    const calls: RecordedCall[] = [];
    let bound = false;
    let restarts = 0;
    let binds = 0;
    const cloneUrls = new Map<string, string>();
    let cloneOrigin = "";
    const runner: Runner = (command, options = {}) => {
      calls.push({ command: [...command], options });
      if (command[0] === "systemctl" && command[1] === "restart") {
        restarts += 1;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (command.includes("bind-source")) {
        if (command.includes("list")) {
          const rows = bound
            ? [
                {
                  repository: "example-owner/sample",
                  repositoryId: "1001",
                  mode: "managed",
                  pinnedInstanceId: "hub",
                  authorityGeneration: 1,
                  boundToThisHub: true,
                },
              ]
            : [];
          return {
            exitCode: 0,
            stdout: `${JSON.stringify({ instanceId: "hub", github: rows, linear: [] })}\n`,
            stderr: "",
          };
        }
        if (command.includes("bind")) {
          binds += 1;
          bound = true;
          return { exitCode: 0, stdout: "", stderr: "" };
        }
      }
      if (
        command[0] === "/usr/bin/gh" &&
        command[1] === "auth" &&
        command[2] === "login"
      ) {
        const config = options.env?.XDG_CONFIG_HOME ?? "";
        const ghDir = join(config, "gh");
        mkdirSync(ghDir, { recursive: true, mode: 0o700 });
        writeFileSync(join(ghDir, "hosts.yml"), "github.com:\n", {
          mode: 0o600,
        });
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (
        command[0] === "/usr/bin/gh" &&
        command[1] === "auth" &&
        command[2] === "setup-git"
      )
        return { exitCode: 0, stdout: "", stderr: "" };
      if (command[0] === "/usr/bin/git" && command[1] === "-C") {
        const clone = command[2] ?? "";
        return {
          exitCode: 0,
          stdout: `${cloneUrls.get(clone) ?? cloneOrigin}\n`,
          stderr: "",
        };
      }
      if (command[0] === "/usr/bin/git" && command[1] === "clone") {
        const url = command[4] ?? "";
        const target = command[5] ?? "";
        mkdirSync(join(target, ".git"), { recursive: true, mode: 0o700 });
        mkdirSync(target, { recursive: true, mode: 0o700 });
        cloneUrls.set(target, url);
        cloneOrigin = url;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (command[1] === "install")
        return { exitCode: 0, stdout: "", stderr: "" };
      return {
        exitCode: 1,
        stdout: "",
        stderr: `unexpected: ${command.join(" ")}`,
      };
    };
    const options = {
      job,
      layout,
      accounts,
      runner,
      agentProgram: join(dir, "agent-program"),
      gitPath: "/usr/bin/git",
      ghPath: "/usr/bin/gh",
      bun: process.execPath,
      waitMs: 2_000,
    };
    const first = await setupAgents(options);
    expect(first.sourceChanged).toBe(true);
    expect(first.sourceBound).toBe(true);
    expect(restarts).toBe(1);
    expect(binds).toBe(1);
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
    expect(lstatSync(first.clone).isDirectory()).toBe(true);
    const publisher = parseSettings(
      readFileSync(paths.publisherConfig, "utf8"),
    );
    expect(publisher.repositories).toEqual(["example-owner/sample"]);
    expect(publisher.tokenFiles).toEqual({
      "example-owner": paths.publishToken,
    });
    expect(lstatSync(paths.hostConfig).mode & 0o777).toBe(0o600);
    expect(lstatSync(paths.publisherConfig).mode & 0o777).toBe(0o600);

    for (const call of calls) {
      const joined = call.command.join(" ");
      for (const secret of [
        tokens.hubRead,
        tokens.dispatcherRead,
        tokens.publish,
        tokens.agent,
      ]) {
        expect(joined).not.toContain(secret);
        if (call.command[0] !== "/usr/bin/gh" || call.command[2] !== "login")
          expect(call.options.input ?? "").not.toContain(secret);
      }
      expect(call.options.input ?? "").not.toContain(tokens.hubRead);
      expect(call.options.input ?? "").not.toContain(tokens.publish);
      expect(call.options.input ?? "").not.toContain(tokens.agent);
    }
    const ghLogin = calls.find(
      (call) =>
        call.command[0] === "/usr/bin/gh" && call.command[2] === "login",
    );
    expect(ghLogin?.options.input).toBe(`${tokens.dispatcherRead}\n`);

    const second = await setupAgents(options);
    expect(second.sourceChanged).toBe(false);
    expect(second.sourceBound).toBe(true);
    expect(restarts).toBe(1);
    expect(binds).toBe(1);
    expect(second.clone).toBe(first.clone);
  } finally {
    feed.closeAllConnections();
    feed.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("another hub's binding and a registry-managed owner are refused before binding", async () => {
  const { dir, layout, paths } = scratchLayout();
  const feed = createServer((_request, response) => {
    response.writeHead(200);
    response.end("ready");
  });
  mkdirSync(layout.runDir, { mode: 0o700 });
  await new Promise<void>((resolve) => feed.listen(paths.feedSocket, resolve));
  try {
    const installed = installedFixture(layout);
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? 0;
    const accounts = {
      hub: { name: "jig-hub", uid, gid, home: layout.hubHome },
      agents: { name: "jig-agents", uid, gid, home: layout.agentsHome },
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
    const stageDir = join(dir, "stage");
    mkdirSync(stageDir, { mode: 0o700 });
    const job: AgentsJob = {
      schema: "jig-hub-install-agents/v1",
      installed,
      repository: REPO,
      tokens: {
        hubRead: { path: join(dir, "a"), staged: false },
        dispatcherRead: { path: join(dir, "b"), staged: false },
        publish: { path: join(dir, "c"), staged: false },
      },
      agent: defaultHarness().name,
      agentSignIn: { path: join(dir, "d"), staged: false },
      stageDir,
      installerUid: uid,
      installerGid: gid,
    };
    for (const [name, token] of [
      ["a", "abc-one"],
      ["b", "abc-two"],
      ["c", "abc-three"],
      ["d", "abc-four"],
    ] as const)
      writeFileSync(join(dir, name), `${token}\n`, { mode: 0o600 });
    let calls = 0;
    await expect(
      setupAgents({
        job,
        layout,
        accounts,
        runner: ((command) => {
          calls += 1;
          return {
            exitCode: 0,
            stdout: "",
            stderr: `unexpected: ${command.join(" ")}`,
          };
        }) as Runner,
        agentProgram: join(dir, "agent-program"),
        gitPath: "/usr/bin/git",
        ghPath: "/usr/bin/gh",
        waitMs: 2_000,
      }),
    ).rejects.toThrow("registry-managed");
    expect(calls).toBe(0);
  } finally {
    feed.closeAllConnections();
    feed.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Codex setup completes device login once and records the private Codex home", async () => {
  const { dir, layout, paths } = scratchLayout();
  try {
    const installed = installedFixture(layout);
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? 0;
    const accounts = {
      hub: { name: "jig-hub", uid, gid, home: layout.hubHome },
      agents: { name: "jig-agents", uid, gid, home: layout.agentsHome },
    };
    writeFileSync(
      paths.hubConfig,
      JSON.stringify({ instanceId: "hub", generation: 1 }),
    );
    const stageDir = join(dir, "stage");
    mkdirSync(stageDir, { mode: 0o700 });
    let bound = false;
    let logins = 0;
    const runner: Runner = (command, options = {}) => {
      if (command[0] === "systemctl")
        return { exitCode: 0, stdout: "", stderr: "" };
      if (command.includes("bind-source")) {
        if (command.includes("list"))
          return {
            exitCode: 0,
            stdout: `${JSON.stringify({
              instanceId: "hub",
              github: bound
                ? [
                    {
                      repository: "example-owner/sample",
                      repositoryId: "1001",
                      mode: "managed",
                      pinnedInstanceId: "hub",
                      boundToThisHub: true,
                    },
                  ]
                : [],
              linear: [],
            })}\n`,
            stderr: "",
          };
        bound = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (command[1] === "login" && command[2] === "--device-auth") {
        logins += 1;
        expect(options.env?.CODEX_HOME).toBe(paths.codexHome);
        mkdirSync(paths.codexHome, { recursive: true, mode: 0o700 });
        writeFileSync(join(paths.codexHome, "auth.json"), "{}\n", {
          mode: 0o600,
        });
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (command[0] === "/usr/bin/gh")
        return { exitCode: 0, stdout: "", stderr: "" };
      if (command[0] === "/usr/bin/git" && command[1] === "-C")
        return {
          exitCode: 0,
          stdout: "https://github.com/Example-Owner/Sample.git\n",
          stderr: "",
        };
      if (command[0] === "/usr/bin/git" && command[1] === "clone") {
        mkdirSync(join(command[5] ?? "", ".git"), { recursive: true });
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (command[1] === "install")
        return { exitCode: 0, stdout: "", stderr: "" };
      return {
        exitCode: 1,
        stdout: "",
        stderr: `unexpected: ${command.join(" ")}`,
      };
    };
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
      runner,
      agentProgram: join(dir, "codex-program"),
      gitPath: "/usr/bin/git",
      ghPath: "/usr/bin/gh",
      waitMs: 2_000,
    };
    const first = await setupAgents(options);
    expect(logins).toBe(1);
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
    expect(logins).toBe(1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
