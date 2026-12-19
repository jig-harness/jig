// The proofs that a repository is unmanaged, each with everything that must
// not count as one, against a forge that answers from a table; and where a
// checkout's remotes come from.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unshimmedGit } from "../../../lib/test-helpers/unshimmed-git.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import {
  type Answer,
  type ForgeReader,
  forgeToken,
  githubReader,
} from "../../../packages/harness/src/forge.ts";
import { modeOf } from "../../../packages/harness/src/mode-record.ts";
import { unmanagedProblem } from "../../../packages/harness/src/mode-verify.ts";
import {
  forgeRemotes,
  remoteOf,
} from "../../../packages/harness/src/remotes.ts";
import { git } from "../../plugin/artifact.ts";
import { fileAnswer, modeRecord, startForge } from "./suite.ts";

type Table = Record<
  string,
  | { status: number; body?: unknown; headers?: Record<string, string> }
  | "no answer"
>;

const owner = { login: "Acme", type: "Organization" };
const REGISTRY = "/repos/acme/.jig-hub-authority";
const LISTING = `${REGISTRY}/contents`;
const RECORD = `${LISTING}/repos/1001.json`;
const DEFAULT = `${REGISTRY}/contents/org-default.json`;
const INSTALLATION = "/installation/repositories?per_page=1";
const MEMBERSHIP = "/user/memberships/orgs/acme";

const SHOWN: Table = {
  "/repos/acme/app": { status: 200, body: { id: 1001, name: "app", owner } },
};
const READABLE: Table = {
  ...SHOWN,
  [REGISTRY]: {
    status: 200,
    body: { id: 9, name: ".jig-hub-authority", owner },
  },
  [LISTING]: { status: 200, body: [{ type: "dir", name: "repos" }] },
};
const ORG_OWNER: Table = {
  ...SHOWN,
  [MEMBERSHIP]: {
    status: 200,
    body: {
      state: "active",
      role: "admin",
      organization: { login: "acme" },
      user: {},
    },
    headers: { "x-oauth-scopes": "read:org, repo, workflow" },
  },
};
const APP: Table = {
  ...SHOWN,
  [INSTALLATION]: {
    status: 200,
    body: {
      total_count: 2,
      repository_selection: "all",
      repositories: [{ id: 1001, owner }],
    },
  },
};

/** A forge that answers from `table`, and 404 for everything else. */
const forgeOf = (table: Table): ForgeReader => ({
  get: async (path): Promise<Answer> => {
    const answer = table[path] ?? { status: 404 };
    return answer === "no answer"
      ? { unanswered: "TimeoutError" }
      : {
          status: answer.status,
          header: (name) => answer.headers?.[name] ?? "",
          body: answer.body,
        };
  },
});

const APP_REMOTE = { host: "github.com", owner: "acme", name: "app" };
const told = async (table: Table): Promise<string> => {
  const problem = await unmanagedProblem([APP_REMOTE], () => forgeOf(table));
  return problem === undefined
    ? "unmanaged"
    : `${problem.code}: ${problem.reason}`;
};

describe("a repository is unmanaged when", () => {
  test.each<[string, Table]>([
    [
      "its owner's registry says so",
      { ...READABLE, [RECORD]: fileAnswer(modeRecord("unmanaged")) },
    ],
    ["the registry holds no record of it and no default", READABLE],
    ["an organization owner with the full scope finds no registry", ORG_OWNER],
    ["an App installed on every repository finds no registry", APP],
  ])("%s", async (_name, table) => {
    expect(await told(table)).toBe("unmanaged");
  });
});

const edited = (table: Table, path: string, body: object): Table => {
  const answer = table[path];
  return answer === undefined || answer === "no answer"
    ? table
    : {
        ...table,
        [path]: { ...answer, body: { ...(answer.body as object), ...body } },
      };
};
const withStatus = (table: Table, path: string, status: number): Table => ({
  ...table,
  [path]: { status, body: {} },
});

describe("no proof is", () => {
  test.each<[string, Table, string]>([
    [
      "a record that says managed",
      { ...READABLE, [RECORD]: fileAnswer(modeRecord("managed")) },
      "is managed by a hub",
    ],
    [
      "a record that is corrupt",
      { ...READABLE, [RECORD]: fileAnswer(modeRecord("unmanaged").trim()) },
      "is corrupt",
    ],
    [
      "a record that is not a file",
      { ...READABLE, [RECORD]: { status: 200, body: [] } },
      "is corrupt",
    ],
    [
      "a missing record in a registry whose files this credential cannot read, or an empty one",
      { ...READABLE, [LISTING]: { status: 404 } },
      "could not be listed (status 404)",
    ],
    ["a forbidden record", withStatus(READABLE, RECORD, 403), "status 403"],
    [
      "a record that did not answer",
      { ...READABLE, [RECORD]: "no answer" },
      "no answer",
    ],
    [
      "a missing record beside a default",
      { ...READABLE, [DEFAULT]: fileAnswer("{}") },
      "the owner's default could not be ruled out (status 200)",
    ],
    [
      "a default that cannot be read",
      withStatus(READABLE, DEFAULT, 500),
      "could not be ruled out (status 500)",
    ],
    [
      "a registry that is merely not shown",
      SHOWN,
      "does not show that it sees",
    ],
    [
      "a registry that is forbidden",
      withStatus(ORG_OWNER, REGISTRY, 403),
      "status 403",
    ],
    [
      "a registry that did not answer",
      { ...ORG_OWNER, [REGISTRY]: "no answer" },
      "no answer",
    ],
    [
      "a registry that has moved",
      withStatus(ORG_OWNER, REGISTRY, 301),
      "status 301",
    ],
    [
      "a registry of another owner",
      edited(READABLE, REGISTRY, { owner: { login: "other" } }),
      "could not be read (status 200)",
    ],
    [
      "a repository that is not shown",
      { ...ORG_OWNER, "/repos/acme/app": { status: 404 } },
      "did not show it",
    ],
    [
      "a repository that now belongs to another owner",
      edited(ORG_OWNER, "/repos/acme/app", { owner: { login: "other" } }),
      "did not show it",
    ],
    [
      "a member who is no owner",
      edited(ORG_OWNER, MEMBERSHIP, { role: "member" }),
      "does not show that it sees",
    ],
    [
      "an owner who has not accepted yet",
      edited(ORG_OWNER, MEMBERSHIP, { state: "pending" }),
      "does not show that it sees",
    ],
    [
      "an owner's token without the full scope",
      {
        ...ORG_OWNER,
        [MEMBERSHIP]: {
          ...(ORG_OWNER[MEMBERSHIP] as object),
          status: 200,
          headers: { "x-oauth-scopes": "read:org, public_repo" },
        },
      },
      "does not show that it sees",
    ],
    [
      "an App installed on selected repositories",
      edited(APP, INSTALLATION, { repository_selection: "selected" }),
      "does not show that it sees",
    ],
    [
      "an App installed for another owner",
      edited(APP, INSTALLATION, {
        repositories: [{ owner: { login: "other" } }],
      }),
      "does not show that it sees",
    ],
    [
      "a membership that could not be read",
      withStatus(ORG_OWNER, MEMBERSHIP, 503),
      "sees every repository of acme (a read that could show it failed: status 503)",
    ],
    [
      "an installation that did not answer",
      { ...SHOWN, [INSTALLATION]: "no answer" },
      "a read that could show it failed: no answer (TimeoutError)",
    ],
    [
      "a user namespace, where ownership is not shown",
      edited(ORG_OWNER, "/repos/acme/app", {
        owner: { login: "acme", type: "User" },
      }),
      "does not show that it sees",
    ],
  ])("%s", async (_name, table, reason) => {
    const problem = await told(table);
    expect(problem).toStartWith("authority-unverified: ");
    expect(problem).toContain(reason);
  });

  test("one unmanaged remote when another is not", async () => {
    const other = { ...APP_REMOTE, owner: "fork" };
    const problem = await unmanagedProblem([APP_REMOTE, other], () =>
      forgeOf(READABLE),
    );
    expect(problem?.reason).toContain("github.com/fork/app");
  });

  test("a host the harness was not installed for", async () => {
    const problem = await unmanagedProblem([APP_REMOTE], () => undefined);
    expect(problem?.reason).toContain("not a forge this harness");
  });
});

test.each([
  ["without its newline", (text: string) => text.trim()],
  ["with other spacing", (text: string) => text.replace(":1,", ": 1,")],
  [
    "with its keys in another order",
    (text: string) =>
      text
        .replace('{"schemaVersion":1,', "{")
        .replace("null}", 'null,"schemaVersion":1}'),
  ],
  [
    "with an unknown key",
    (text: string) => text.replace("null}", 'null,"note":1}'),
  ],
  [
    "of another version",
    (text: string) => text.replace(':1,"mode"', ':2,"mode"'),
  ],
  [
    "that pins an instance while unmanaged",
    (text: string) =>
      text.replace('"pinnedInstanceId":null', '"pinnedInstanceId":"hub-a"'),
  ],
])("a registry record %s is corrupt", (_name, edit) => {
  const text = modeRecord("unmanaged");
  expect(modeOf(text)).toEqual({ ok: true, value: "unmanaged" });
  expect(edit(text)).not.toBe(text);
  expect(modeOf(edit(text)).ok).toBe(false);
});

test("a drained removal is read on an unmanaged record only", () => {
  const drained = (mode: "managed" | "unmanaged") =>
    modeRecord(mode).replace(
      "null}\n",
      'null,"drainedRemoval":{"authorizedBy":"a","drainedAtMs":5}}\n',
    );
  expect(modeOf(drained("unmanaged")).ok).toBe(true);
  expect(modeOf(drained("managed")).ok).toBe(false);
});

describe("the forge reader", () => {
  test("sends the credential, follows no redirect and gives up at the deadline", async () => {
    const forge = startForge();
    try {
      forge.answers.set("/moved", {
        status: 302,
        headers: { location: `${forge.apiBase}/elsewhere` },
      });
      const reader = githubReader(
        forge.apiBase,
        "t",
        AbortSignal.timeout(5_000),
      );
      expect(await reader.get("/moved")).toMatchObject({ status: 302 });
      expect(forge.requests).toEqual([
        { path: "/moved", authorization: "Bearer t" },
      ]);
      const late = githubReader(forge.apiBase, "t", AbortSignal.abort());
      expect(await late.get("/moved")).toHaveProperty("unanswered");
      expect(forge.requests).toHaveLength(1);
    } finally {
      forge.stop();
    }
  });

  test("asks once more when no answer came, and never after one", async () => {
    let asked = 0;
    // A connection closed without an answer, the first time only.
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket) {
          asked++;
          if (asked > 1)
            socket.write(
              "HTTP/1.1 503 Unavailable\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
            );
          socket.end();
        },
      },
    });
    try {
      const reader = githubReader(
        `http://127.0.0.1:${server.port}`,
        undefined,
        AbortSignal.timeout(5_000),
      );
      expect(await reader.get("/x")).toMatchObject({ status: 503, body: {} });
      expect(asked).toBe(2);
      expect(await reader.get("/x")).toMatchObject({ status: 503 });
      expect(asked).toBe(3);
    } finally {
      server.stop(true);
    }
  });

  test("reads no more than a megabyte of an answer", async () => {
    const forge = startForge();
    try {
      forge.answers.set("/large", {
        status: 200,
        body: "x".repeat((1 << 20) + 1),
      });
      const reader = githubReader(
        forge.apiBase,
        undefined,
        AbortSignal.timeout(5_000),
      );
      expect(await reader.get("/large")).toMatchObject({
        status: 200,
        body: undefined,
        unreadable: "larger than 1 MiB",
      });
    } finally {
      forge.stop();
    }
  });
});

test("an answer that is not JSON is told apart from a repository that is not there", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("<html>sign in</html>"),
  });
  try {
    const reader = githubReader(
      `http://127.0.0.1:${server.port}`,
      undefined,
      AbortSignal.timeout(5_000),
    );
    const problem = await unmanagedProblem([APP_REMOTE], () => reader);
    expect(problem?.reason).toContain("did not show it (status 200, not JSON)");
  } finally {
    server.stop(true);
  }
});

describe.skipIf(
  skipsOnWindows("file-system", "the stand-ins for gh are shell scripts"),
)("the person's token", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "jig-gh-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** What a gh that does `script` gives, and what is said about it. */
  const ask = (script: string): { token?: string; said: string[] } => {
    const gh = join(dir, "gh");
    writeFileSync(gh, `#!/bin/sh\n${script}\n`);
    chmodSync(gh, 0o755);
    const said: string[] = [];
    const token = forgeToken(
      "github.com",
      { git: "/usr/bin/git", gh },
      dir,
      {},
      (line) => said.push(line),
    );
    return { ...(token === undefined ? {} : { token }), said };
  };

  test("comes from gh, and a gh that gives none is told without what it printed", () => {
    expect(ask("echo secret")).toEqual({ token: "secret", said: [] });
    for (const [script, why] of [
      ["echo secret; exit 4", "exit status 4"],
      ["echo secret; kill -KILL $$", "ended by SIGKILL"],
      ["echo two secret words", "it printed no token"],
    ] as const) {
      const { token, said } = ask(script);
      expect(token).toBeUndefined();
      expect(said).toEqual([
        `gh gave no token for github.com (${why}); the forge is asked without one`,
      ]);
    }
    const missing: string[] = [];
    const programs = { git: "/usr/bin/git", gh: join(dir, "none") };
    forgeToken("github.com", programs, dir, {}, (line) => missing.push(line));
    expect(missing[0]).toContain("(ENOENT)");
  });
});

describe("a checkout's remotes", () => {
  const program = unshimmedGit() ?? "git";
  let checkout: string;
  beforeAll(() => {
    checkout = mkdtempSync(join(tmpdir(), "jig-remotes-"));
    git(checkout, ["init", "-q"]);
  });
  afterAll(() => rmSync(checkout, { recursive: true, force: true }));
  const names = (): string[] | string => {
    const remotes = forgeRemotes(program, checkout);
    return remotes.ok
      ? remotes.value.map((r) => `${r.host}/${r.owner}/${r.name}`).sort()
      : remotes.reason;
  };

  test("are the fetch and push addresses of every remote, as git rewrites them", () => {
    expect(names()).toContain("has no forge remote");
    git(checkout, [
      "remote",
      "add",
      "origin",
      "https://github.com/acme/app.git",
    ]);
    git(checkout, [
      "remote",
      "set-url",
      "--push",
      "origin",
      "git@github.com:me/app.git",
    ]);
    git(checkout, ["remote", "add", "up", "short:acme/lib"]);
    git(checkout, [
      "config",
      "url.ssh://git@forge.example/.insteadOf",
      "short:",
    ]);
    expect(names()).toEqual([
      "forge.example/acme/lib",
      "github.com/acme/app",
      "github.com/me/app",
    ]);
    git(checkout, [
      "config",
      "branch.topic.pushRemote",
      "https://github.com/third/app",
    ]);
    git(checkout, ["config", "branch.topic.remote", "origin"]);
    expect(names()).toContain("github.com/third/app");
  });

  test("an address a branch names is the one git rewrites it to", () => {
    const setting = "branch.topic.pushRemote";
    git(checkout, ["config", setting, "https://github.com/third/app"]);
    const rule = "url.https://forge.example/moved/";
    git(checkout, ["config", `${rule}.insteadOf`, "https://github.com/third/"]);
    expect(names()).toContain("forge.example/moved/app");
    expect(names()).not.toContain("github.com/third/app");
    git(checkout, ["config", `${rule}.pushInsteadOf`, "https://x.example/"]);
    expect(names()).toContain("pushInsteadOf is set");
    git(checkout, ["config", "--remove-section", rule]);
  });

  test("the repository gh was told to use is one of them", () => {
    const setting = "remote.origin.gh-resolved";
    const before = names();
    git(checkout, ["config", setting, "base"]);
    expect(names()).toEqual(before);
    git(checkout, ["config", setting, "parent/app"]);
    expect(names()).toContain("github.com/parent/app");
    git(checkout, ["config", setting, "ghe.example/parent/app"]);
    expect(names()).toContain("ghe.example/parent/app");
    git(checkout, ["config", setting, "parent"]);
    expect(names()).toContain("gh-resolved setting");
    git(checkout, ["config", "--unset", setting]);
  });

  test("a git that fails refuses, and says how", () => {
    const failing = (path: string): string => {
      const remotes = forgeRemotes(path, checkout);
      return remotes.ok ? "read" : remotes.reason;
    };
    expect(failing(join(checkout, "no-git"))).toContain("(git remote: ENOENT)");
    expect(failing("/bin/false")).toContain("(git remote: exit status 1)");
  });

  test("a remote that is on no forge refuses them all", () => {
    git(checkout, ["remote", "add", "near", "/srv/git/app.git"]);
    expect(names()).toContain("not a repository on a forge");
    git(checkout, ["remote", "remove", "near"]);
  });
});

test.each([
  ["https://github.com/acme/app.git", "github.com/acme/app"],
  ["https://user:token@GitHub.com/acme/app", "github.com/acme/app"],
  ["ssh://git@github.com:22/acme/app.git/", "github.com/acme/app"],
  ["https://forge.example:8443/acme/app.git", "forge.example:8443/acme/app"],
  ["git@github.com:acme/app.git", "github.com/acme/app"],
  ["https://github.com/acme/app.git/extra", undefined],
  ["https://github.com/../app", undefined],
  ["file:///srv/app.git", undefined],
  ["../app", undefined],
  ["C:\\work\\app", undefined],
])("the address %s names %p", (address, expected) => {
  const remote = remoteOf(address);
  expect(
    remote === undefined
      ? undefined
      : `${remote.host}/${remote.owner}/${remote.name}`,
  ).toBe(expected);
});
