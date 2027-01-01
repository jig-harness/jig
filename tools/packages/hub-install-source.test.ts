// Scope: unit and reconciliation tests for hub-install credentials, answer
// staging, hub.json source merges, and Hub source binding list parsing.
import { expect, test } from "bun:test";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSources } from "../../packages/hub/src/program/sources-config.ts";
import {
  cleanupStagedAgents,
  collectAgentsJob,
  type Prompter,
  prompterFor,
} from "../hub-install/answers.ts";
import type { Runner } from "../hub-install/commands.ts";
import { validateGithubTokens } from "../hub-install/credentials.ts";
import {
  DEFAULT_LAYOUT,
  type HubInstallLayout,
  pathsOf,
} from "../hub-install/layout.ts";
import {
  bindingState,
  configureHubSource,
  parseBindingList,
  withGithubSource,
} from "../hub-install/source.ts";

const REPO = {
  owner: "Example-Owner",
  ownerId: "9001",
  name: "Sample",
  repositoryId: "1001",
} as const;

function scratchSourceLayout() {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-source-"));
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
  mkdirSync(layout.etcDir, { recursive: true, mode: 0o755 });
  return { dir, layout, paths: pathsOf(layout) };
}

function makeGithubFetch(
  opts: {
    readonly publishPush?: boolean;
    readonly publishScopes?: string | null;
    readonly publishPullsStatus?: number;
    readonly isPrivate?: boolean;
    readonly userStatusFor?: Readonly<Record<string, number>>;
    readonly onRequest?: (url: string, init?: RequestInit) => void;
  } = {},
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    opts.onRequest?.(url, init);
    const token = (
      new Headers(init?.headers).get("Authorization") ?? ""
    ).replace(/^Bearer /, "");
    const statusOverride = opts.userStatusFor?.[token];
    if (statusOverride !== undefined)
      return new Response(JSON.stringify({ message: "refused" }), {
        status: statusOverride,
      });
    const isPublish = token === "token-publish";
    const headers = new Headers();
    if (
      isPublish &&
      opts.publishScopes !== undefined &&
      opts.publishScopes !== null
    )
      headers.set("x-oauth-scopes", opts.publishScopes);
    if (url.endsWith("/user"))
      return new Response(
        JSON.stringify({ login: `person-${token.slice(-1)}` }),
        { status: 200, headers },
      );
    if (url.endsWith("/repos/Example-Owner/Sample"))
      return new Response(
        JSON.stringify({
          id: 1001,
          name: "Sample",
          private: opts.isPrivate ?? true,
          owner: { id: 9001, login: "Example-Owner" },
          permissions: {
            pull: true,
            push: isPublish ? (opts.publishPush ?? true) : false,
          },
        }),
        { status: 200, headers },
      );
    if (url.includes("/repos/Example-Owner/Sample/pulls"))
      return new Response("[]", {
        status: opts.publishPullsStatus ?? 200,
        headers,
      });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
}

test("the three GitHub tokens are checked separately, enforce publish rights and fixed HTTPS origin", async () => {
  const calls: {
    url: string;
    authorization: string | null;
    redirect?: RequestInit["redirect"];
  }[] = [];
  const fakeFetch = makeGithubFetch({
    userStatusFor: { invalid: 401 },
    onRequest: (url, init) => {
      calls.push({
        url,
        authorization: new Headers(init?.headers).get("Authorization"),
        redirect: init?.redirect,
      });
    },
  });
  const tokens = {
    hubRead: "token-hub",
    dispatcherRead: "token-dispatch",
    publish: "token-publish",
  };
  const checked = await validateGithubTokens("Example-Owner/Sample", tokens, {
    fetch: fakeFetch,
    ...({ apiBase: "http://127.0.0.1:9999" } as Record<string, unknown>),
  });
  expect(checked.repository).toEqual(REPO);
  expect(checked.logins).toEqual({
    hubRead: "person-b",
    dispatcherRead: "person-h",
    publish: "person-h",
  });
  for (const call of calls) {
    expect(call.url.startsWith("https://api.github.com/")).toBe(true);
    expect(call.redirect).toBe("manual");
  }
  expect(calls.filter((call) => call.url.endsWith("/user"))).toHaveLength(3);
  expect(
    calls.filter((call) => call.url.endsWith("/repos/Example-Owner/Sample")),
  ).toHaveLength(3);
  expect(
    calls.filter((call) => call.url.includes("/pulls?state=all&per_page=1")),
  ).toHaveLength(1);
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

  await expect(
    validateGithubTokens("Example-Owner/Sample", tokens, {
      fetch: makeGithubFetch({ publishPush: false }),
    }),
  ).rejects.toThrow("does not have push permission");

  await expect(
    validateGithubTokens("Example-Owner/Sample", tokens, {
      fetch: makeGithubFetch({ publishPush: true, publishScopes: "read:user" }),
    }),
  ).rejects.toThrow("lacks repository write scope");

  await expect(
    validateGithubTokens("Example-Owner/Sample", tokens, {
      fetch: makeGithubFetch({
        publishPush: true,
        publishScopes: "public_repo",
        isPrivate: true,
      }),
    }),
  ).rejects.toThrow("lacks repository write scope");

  await expect(
    validateGithubTokens("Example-Owner/Sample", tokens, {
      fetch: makeGithubFetch({
        publishPush: true,
        publishScopes: "public_repo",
        isPrivate: false,
      }),
    }),
  ).resolves.toMatchObject({ repository: REPO });

  await expect(
    validateGithubTokens("Example-Owner/Sample", tokens, {
      fetch: makeGithubFetch({ publishPush: true, publishPullsStatus: 403 }),
    }),
  ).rejects.toThrow("publishing token cannot read the repository");

  await expect(
    validateGithubTokens("Example-Owner/Sample", tokens, {
      fetch: makeGithubFetch({ userStatusFor: { "token-hub": 302 } }),
    }),
  ).rejects.toThrow("GitHub answered 302");
});

test("hub.json gains one repository and refuses registry-managed or foreign sources", () => {
  const { dir, paths } = scratchSourceLayout();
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

test("binding list rows parse the running Hub array shape and map every state", () => {
  expect(
    bindingState(
      parseBindingList(
        '[{"source":"example-owner/sample","state":"served","bindings":"hub"}]\n',
      ),
      REPO,
    ),
  ).toEqual({ kind: "bound" });
  expect(
    bindingState(
      parseBindingList(
        '[{"source":"example-owner/sample","state":"not-bound","bindings":"hub"}]\n',
      ),
      REPO,
    ),
  ).toEqual({ kind: "unbound" });
  expect(
    bindingState(
      parseBindingList(
        '[{"source":"example-owner/sample","state":"another-hub","bindings":"hub","otherHub":"hub-2"}]\n',
      ),
      REPO,
    ),
  ).toEqual({ kind: "refused", state: "another-hub", otherHub: "hub-2" });
  expect(
    bindingState(
      parseBindingList(
        '[{"source":"example-owner/sample","state":"giving-back","bindings":"hub"}]\n',
      ),
      REPO,
    ),
  ).toEqual({ kind: "refused", state: "giving-back" });
  expect(bindingState(parseBindingList("[]\n"), REPO)).toEqual({
    kind: "missing",
  });
  expect(() => parseBindingList('{"instanceId":"hub","github":[]}\n')).toThrow(
    "did not answer its source bindings list with JSON",
  );
});

test("configureHubSource reconciles a pending restart on rerun even when already bound", async () => {
  const { dir, layout, paths } = scratchSourceLayout();
  try {
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? 0;
    writeFileSync(
      paths.hubConfig,
      JSON.stringify({
        instanceId: "hub",
        generation: 1,
        sources: {
          github: {
            tokenFile: paths.hubReadToken,
            webhookSecretFiles: [paths.webhookSecret],
            repositories: [REPO],
          },
        },
      }),
    );
    let restarts = 0;
    const runner: Runner = (command) => {
      if (command[0] === "systemctl" && command[1] === "restart") {
        restarts += 1;
        return restarts === 1
          ? { exitCode: 1, stdout: "", stderr: "restart interrupted" }
          : { exitCode: 0, stdout: "", stderr: "" };
      }
      if (command.includes("bind-source") && command.includes("list"))
        return {
          exitCode: 0,
          stdout:
            '[{"source":"example-owner/sample","state":"served","bindings":"hub"}]\n',
          stderr: "",
        };
      return {
        exitCode: 1,
        stdout: "",
        stderr: `unexpected: ${command.join(" ")}`,
      };
    };
    const sourceRunner = {
      installed: join(layout.installRoot, "a".repeat(40)),
      bun: process.execPath,
      layout,
      paths,
      hub: { uid, gid },
      runner,
      waitForReady: async () => undefined,
    };
    await expect(
      configureHubSource(sourceRunner, REPO, "hub", 1000),
    ).rejects.toThrow("Restarting the hub failed");
    expect(restarts).toBe(1);

    const resumed = await configureHubSource(sourceRunner, REPO, "hub", 1000);
    expect(resumed).toEqual({ changed: false, bound: true });
    expect(restarts).toBe(2);

    const steady = await configureHubSource(sourceRunner, REPO, "hub", 1000);
    expect(steady).toEqual({ changed: false, bound: true });
    expect(restarts).toBe(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("answers stage privately, keep terminal prompter for partial flags and clean up on failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-answers-"));
  try {
    chmodSync(dir, 0o700);
    const stageDir = join(dir, "runtime");
    mkdirSync(stageDir, { mode: 0o700 });
    const callerFile = join(dir, "caller-token");
    writeFileSync(callerFile, "caller-secret\n", { mode: 0o600 });

    expect(prompterFor({}, true)).toBeDefined();
    expect(prompterFor({}, false)).toBeUndefined();

    const asked: string[] = [];
    const tokens = {
      dispatcherRead: "dispatch-secret-token",
      publish: "token-publish",
      agent: "agent-secret-token",
    };
    const prompter: Prompter = {
      async ask(question) {
        asked.push(question);
        if (question.includes("Repository")) return "Example-Owner/Sample";
        return "";
      },
      async secret(question) {
        asked.push(question);
        if (question.includes("Dispatcher read")) return tokens.dispatcherRead;
        if (question.includes("Publishing")) return tokens.publish;
        return tokens.agent;
      },
    };
    const collected = await collectAgentsJob({
      installed: join(dir, "a".repeat(40)),
      hubRead: { file: callerFile },
      stageDir,
      prompter,
      fetch: makeGithubFetch(),
    });
    expect(asked.some((q) => q.includes("Repository"))).toBe(true);
    expect(asked.some((q) => q.includes("Hub read"))).toBe(false);
    expect(asked.some((q) => q.includes("Dispatcher"))).toBe(true);
    expect(asked.some((q) => q.includes("Publishing"))).toBe(true);
    expect(asked.some((q) => q.includes("Agent tool"))).toBe(true);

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

    const codexOnly = await collectAgentsJob({
      installed: join(dir, "a".repeat(40)),
      repository: "Example-Owner/Sample",
      hubRead: { file: callerFile },
      dispatcherRead: { token: tokens.dispatcherRead },
      publish: { token: tokens.publish },
      availableAgents: ["codex"],
      stageDir,
      fetch: makeGithubFetch(),
    });
    expect(codexOnly.job.agent).toBe("codex");
    expect(codexOnly.job.agentSignIn).toBeUndefined();
    cleanupStagedAgents(stageDir);

    await expect(
      collectAgentsJob({
        installed: join(dir, "a".repeat(40)),
        repository: "Example-Owner/Sample",
        hubRead: { file: callerFile },
        dispatcherRead: { token: "staged-dispatcher-secret" },
        publish: { token: "staged-publish-secret" },
        stageDir,
        fetch: makeGithubFetch({ userStatusFor: { "caller-secret": 401 } }),
      }),
    ).rejects.toThrow("cannot read GitHub");
    expect(readdirSync(join(stageDir, "secrets"))).toEqual([]);
    expect(readdirSync(stageDir).filter((name) => name !== "secrets")).toEqual(
      [],
    );
    expect(readFileSync(callerFile, "utf8")).toBe("caller-secret\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
