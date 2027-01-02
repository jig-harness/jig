// The last word before a moved script publishes (`OP-ID-11`): every kind of
// publication, through the transport that sends it, is proven again against
// the strict fake GitHub, and nothing is sent once the target became managed
// after the run started.

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { unshimmedGit } from "../../../lib/test-helpers/unshimmed-git.ts";
import {
  provenTargets,
  writtenProof,
} from "../../../packages/harness/src/local/admission.ts";
import { LAUNCH_PROOF } from "../../../packages/harness/src/local/launch-proof.ts";
import { recordText } from "../../../packages/hub/src/core/source-bindings/__tests__/fixtures.ts";
import { unmanagedGuard } from "../../../packages/harness/src/local/publication.ts";
import { git } from "../../plugin/artifact.ts";
import { github } from "../../../plugin/shared/changelog/hosting.ts";
import { githubFetchTransport } from "../../../plugin/shared/outbound/github-fetch.ts";
import {
  guardedRunner,
  guardPublications,
  publicationRefusal,
} from "../../../plugin/shared/outbound/publication.ts";
import { httpTransport as jiraTransport } from "../../../packages/harness/src/shared/tracker/jira/transport.ts";
import { httpTransport as linearTransport } from "../../../packages/harness/src/shared/tracker/linear-transport.ts";
import { httpTransport as trackerTransport } from "../../../packages/harness/src/shared/tracker/github/transport.ts";
import { currentMs } from "../../../plugin/shared/time.ts";
import type { FakeRepository } from "../source-bindings/fake-repository.ts";
import { seed } from "../source-bindings/github-registry.ts";
import { Estate, records, UNMANAGED } from "./github-estate.ts";

const GIT = unshimmedGit() ?? "git";
const scratch = mkdtempSync(join(tmpdir(), "jig-publication-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let made = 0;
function checkout(address = "https://github.com/acme/app.git"): string {
  const dir = join(scratch, `checkout-${made++}`);
  mkdirSync(dir);
  git(dir, ["init", "-q"]);
  git(dir, ["remote", "add", "origin", address]);
  return dir;
}

let estate: Estate;
let registry: FakeRepository;
let trees: Record<string, string>[];
let said: string[];
let dir: string;

beforeEach(async () => {
  estate = new Estate();
  trees = await records(UNMANAGED, { authorityGeneration: 2 });
  registry = estate.registry(trees.slice(0, 2));
  said = [];
  dir = checkout();
  homes("acme/app");
});
afterEach(() => {
  guardPublications(undefined);
  expect(estate.fake.defects).toEqual([]);
});

/** What GitHub says every node is in. */
const homes = (...slugs: (string | null)[]): void => {
  estate.nodes = slugs.map((slug) =>
    slug === null
      ? null
      : { __typename: "Issue", repository: { nameWithOwner: slug } },
  );
};

/** The last commit of the registry, which the next one follows. */
const head = (): string | null => registry.refs.get("refs/heads/main") ?? null;

const becomesManaged = (): void => {
  seed(registry, trees.slice(2), head());
};

/** Installs the guard of a process working in `dir` with `extra` in its environment. */
function install(extra: Record<string, string> = {}): void {
  const env = {
    HOME: join(dir, "home"),
    JIG_HOME: join(dir, "person"),
    PATH: process.env.PATH,
    ...extra,
  };
  guardPublications(
    unmanagedGuard(
      {
        place: {
          recordPath: join(dir, "none"),
          caller: { cwd: dir, uid: undefined },
          running: { platform: "none", executable: "none" },
        },
        env,
        installed: () => ({
          ok: true,
          value: { record: { programs: { git: GIT } } } as never,
        }),
        admission: () => ({
          ok: true,
          value: { github: estate.github(), stated: estate.stated() },
        }),
      },
      (line) => said.push(line),
    ),
  );
}

/** Runs `argv` through the runner every script's `gh` and `git` goes through. */
async function runs(
  argv: string[],
  options: {
    stdin?: string;
    cwd?: string;
    env?: Record<string, string | undefined>;
    signal?: AbortSignal;
  } = {},
): Promise<string> {
  const run = guardedRunner(
    () => Promise.resolve("sent"),
    ({ reason }) => reason,
  );
  return run(argv, options);
}

const answered = (body: unknown) => {
  const sent: string[] = [];
  return {
    sent,
    fetch: ((url: string | URL | Request) => {
      sent.push(String(url));
      return Promise.resolve(Response.json(body));
    }) as typeof fetch,
  };
};

/** GitHub's transport as the trackers and the stores send through it. */
const writer = (send: typeof fetch) =>
  githubFetchTransport({
    baseUrl: "https://api.github.com",
    token: () => "gho_any",
    credential: "any",
    caller: "test",
    record: () => undefined,
    fetch: send,
  });
const call = () => ({
  signal: new AbortController().signal,
  deadlineAt: currentMs() + 20_000,
});

const MUTATION =
  "mutation($id: ID!) { resolveReviewThread(input: {threadId: $id}) { clientMutationId } }";

/** Each publishing step the scripts have, as the transport that sends it sees it: whether it was sent. */
const STEPS: Record<string, () => Promise<boolean>> = {
  "a push": async () =>
    (await runs(["git", "push", "origin", "HEAD"])) === "sent",
  "a reply on a thread": async () =>
    (await runs([
      "gh",
      "api",
      "graphql",
      "-f",
      `query=${MUTATION}`,
      "-f",
      "id=PRRT_1",
    ])) === "sent",
  "a mutation sent on standard input": async () =>
    (await runs(["gh", "api", "graphql", "--include", "--input", "-"], {
      stdin: JSON.stringify({ query: MUTATION, variables: { id: "PRRT_1" } }),
    })) === "sent",
  "an edit of the pull request": async () =>
    (await runs([
      "gh",
      "api",
      "-X",
      "PATCH",
      "repos/acme/app/pulls/3",
      "-f",
      "body=x",
    ])) === "sent",
  "a label": async () =>
    (await runs(["gh", "pr", "edit", "3", "--add-label", "x"])) === "sent",
  "a merge": async () =>
    (await runs(["gh", "pr", "merge", "3", "--squash"])) === "sent",
  "a tracker write over HTTPS": async () => {
    const { sent, fetch: send } = answered({ data: {} });
    await trackerTransport(
      "https://api.github.com/graphql",
      "gho_any",
      send,
    )(MUTATION, { id: "I_1" }).catch(() => undefined);
    return sent.length > 0;
  },
  "a REST write": async () => {
    const { sent, fetch: send } = answered({});
    await writer(send).rest({
      method: "POST",
      path: "repos/acme/app/issues/3/comments",
      body: { body: "x" },
      ...call(),
    });
    return sent.length > 0;
  },
  "a GraphQL write": async () => {
    const { sent, fetch: send } = answered({ data: {} });
    await writer(send).graphql({
      query: MUTATION,
      variables: { id: "I_1" },
      ...call(),
    });
    return sent.length > 0;
  },
  "a workflow run started again": async () => {
    const sent: string[][] = [];
    const gh = (args: string[]) => {
      sent.push(args);
      return "";
    };
    const reason = await github(dir, gh, undefined, () => ({
      PATH: process.env.PATH,
      HOME: join(dir, "home"),
      JIG_HOME: join(dir, "person"),
    })).rerun(7);
    if (said.length === 0) expect(reason).toBeNull();
    return sent.length > 0;
  },
};

describe("a publication is proven again when it is made", () => {
  for (const [name, step] of Object.entries(STEPS))
    test(`${name} is sent while the target is unmanaged, and refused once it is managed`, async () => {
      install();
      const sent = await step();
      expect(said).toEqual([]);
      expect(sent).toBe(true);
      becomesManaged();
      expect(await step()).toBe(false);
      expect(said).toHaveLength(1);
      expect(said[0]).toStartWith("jig: authority-unverified: ");
      expect(said[0]).toContain("it is managed by a hub");
    });

  test("without a guard nothing is asked", async () => {
    becomesManaged();
    expect(await runs(["git", "push"])).toBe("sent");
    expect(estate.fake.requests).toEqual([]);
  });

  test("each one reads GitHub again", async () => {
    install();
    await runs(["git", "push"]);
    const first = estate.calls.length;
    expect(first).toBeGreaterThan(0);
    await runs(["git", "push"]);
    expect(estate.calls.length).toBeGreaterThan(first + 2);
  });

  test("a run that only reads is not held up", async () => {
    install();
    becomesManaged();
    for (const argv of [
      ["git", "fetch", "origin"],
      ["gh", "pr", "view", "3"],
      ["gh", "api", "repos/acme/app/pulls/3"],
      ["gh", "api", "-X", "GET", "search/issues", "-f", "q=x"],
      ["gh", "api", "graphql", "-f", "query={ viewer { login } }"],
    ])
      expect(await runs(argv)).toBe("sent");
    expect(estate.calls).toEqual([]);
  });
});

describe("what the publication writes to is proven, not only the checkout", () => {
  const other = async () => {
    estate.repository("other", 1002);
    const [, text] = Object.entries((await records({}))[1] ?? {}).find(
      ([path]) => path.startsWith("repos/"),
    ) ?? ["", ""];
    seed(
      registry,
      [{ ...trees[1], "repos/1002.json": text } as Record<string, string>],
      head(),
    );
  };
  const REFUSED = /^authority-unverified: .*acme\/other: it is managed/;

  test("a thread that is in another, managed repository", async () => {
    await other();
    homes("acme/other");
    install();
    expect(
      await runs([
        "gh",
        "api",
        "graphql",
        "-f",
        `query=${MUTATION}`,
        "-f",
        "id=PRRT_9",
      ]),
    ).toMatch(REFUSED);
  });

  test("a literal push URL rewritten to another repository", async () => {
    await other();
    install();
    const literal = "https://github.com/acme/alias.git";
    git(dir, [
      "config",
      "url.https://github.com/acme/other.git.insteadOf",
      literal,
    ]);
    expect(await runs(["git", "push", literal, "HEAD"])).toMatch(REFUSED);
  });

  test("an address git rewrites before it pushes", async () => {
    await other();
    install();
    const typed = "https://github.com/acme/elsewhere";
    const push = ["git", "push", `${typed}.git`, "HEAD"];
    const base = "url.https://github.com/acme/other";
    git(dir, ["config", `${base}.insteadOf`, typed]);
    expect(await runs(push)).toMatch(REFUSED);
    git(dir, ["config", "--unset", `${base}.insteadOf`]);
    git(dir, ["config", `${base}.pushInsteadOf`, typed]);
    expect(await runs(push)).toContain("pushInsteadOf is configured");
  });
  test("a repository named by an option, a variable, a route or an address", async () => {
    await other();
    install();
    for (const [argv, env] of [
      [["gh", "pr", "comment", "3", "-R", "acme/other"], {}],
      [["gh", "pr", "comment", "3"], { GH_REPO: "acme/other" }],
      [["gh", "api", "-XPOST", "repos/acme/other/issues/1/labels"], {}],
      [["gh", "pr", "merge", "https://github.com/acme/other/pull/3"], {}],
      [["git", "push", "https://github.com/acme/other.git", "HEAD"], {}],
    ] as const)
      expect(
        await runs([...argv], { env: { PATH: process.env.PATH, ...env } }),
      ).toMatch(REFUSED);
  });

  test("the repository gh is told to use in the whole environment", async () => {
    await other();
    install({ GH_REPO: "acme/other" });
    expect(await runs(["gh", "pr", "comment", "3"])).toMatch(REFUSED);
    const route = "repos/{owner}/{repo}/pulls/3";
    expect(await runs(["gh", "api", "-XPATCH", route])).toMatch(REFUSED);
  });

  test("the tree a drive names", async () => {
    await other();
    install({
      DRIVE_PR_WORKTREE: checkout("https://github.com/acme/other.git"),
      DRIVE_PR_TARGET: "3",
    });
    expect(await runs(["gh", "pr", "ready", "3"])).toMatch(REFUSED);
  });

  test("a push run in another directory", async () => {
    await other();
    install();
    const at = checkout("https://github.com/acme/other.git");
    expect(await runs(["git", "-C", at, "push"])).toMatch(REFUSED);
    expect(await runs(["git", "push"], { cwd: at })).toMatch(REFUSED);
  });

  test("the repository the configuration keeps issues in", async () => {
    await other();
    const path = join(dir, ".config", "jig.yaml");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      "issue_tracker:\n  github:\n    repository: acme/other\n",
    );
    install();
    expect(await runs(["gh", "issue", "create"])).toMatch(REFUSED);
  });
});

describe("a write is told from a read as gh tells it", () => {
  for (const argv of [
    ["gh", "api", "-iXDELETE", "repos/acme/app/issues/1"],
    ["gh", "api", "-X", "GET", "-X", "POST", "repos/acme/app/issues"],
    ["gh", "issue", "comment", "5", "--body", "--help"],
  ])
    test(argv.join(" "), async () => {
      install();
      becomesManaged();
      expect(await runs(argv)).toMatch(/^authority-unverified: /);
    });
});

describe("the guard and the run it lets through", () => {
  test("the caller's own last check runs after the proof and can stop the start", async () => {
    install();
    let proven = 0;
    const started: string[][] = [];
    const run = guardedRunner(
      (argv: string[], _options: { beforeStart?: () => Promise<void> }) => {
        started.push(argv);
        return Promise.resolve("sent");
      },
      ({ reason }) => reason,
    );
    const beforeStart = () => {
      proven = estate.calls.length;
      return Promise.reject(new Error("superseded"));
    };
    await expect(run(["git", "push"], { beforeStart })).rejects.toThrow(
      "superseded",
    );
    expect(proven).toBeGreaterThan(0);
    expect(started).toEqual([]);
  });

  test("the proof's time counts against the run's deadline", async () => {
    install();
    const given: (number | undefined)[] = [];
    const run = guardedRunner(
      (_argv: string[], { timeoutSec }: { timeoutSec?: number }) => {
        given.push(timeoutSec);
        return Promise.resolve("sent");
      },
      ({ reason }) => reason,
    );
    expect(await run(["git", "push"], { timeoutSec: 20 })).toBe("sent");
    expect(given[0]).toBeLessThan(20);
    expect(await run(["git", "push"], { timeoutSec: 0.0001 })).toContain(
      "took all the time it had",
    );
    expect(given).toHaveLength(1);
  });

  test("a cancelled publication never starts the writer", async () => {
    install();
    expect(
      await runs(["git", "push"], { signal: AbortSignal.abort() }),
    ).toContain("publication was cancelled");
    expect(estate.calls).toEqual([]);
  });
});

describe("what cannot be told is refused", () => {
  const REFUSED = /^authority-unverified: /;

  test("refuses a GraphQL write whose complete targets cannot be read", async () => {
    install();
    const query =
      'mutation { resolveReviewThread(input: {threadId: "T_1"}) { clientMutationId } second: resolveReviewThread(input: {threadId: "T_2"}) { clientMutationId } }';
    expect(
      await runs(["gh", "api", "graphql", "-f", `query=${query}`]),
    ).toMatch(REFUSED);
  });

  test.each(["notion", "store"] as const)(
    "refuses an unbound %s write",
    async (system) => {
      install();
      expect(
        await publicationRefusal({
          system,
          act: "append",
          repositories: [],
          nodes: [],
        }),
      ).toMatchObject({ code: "authority-unverified" });
    },
  );

  test("a command that cannot be read", async () => {
    install();
    for (const argv of [
      ["gh", "api", "graphql", "-F", "query=@document.graphql"],
      ["gh", "api", "graphql", "--input", "body.json"],
      ["git", "-c", "remote.origin.url=https://x.example/a/b", "push"],
      ["git", "push", "/srv/mirror.git"],
      ["git", "-c", "alias.p=push", "p"],
      ["git", "lfs", "push", "origin", "main"],
      ["git", "subtree", "push", "--prefix=a", "origin", "main"],
      ["gh", "api", "repositories/1002/issues/3/comments", "-f", "body=x"],
      [
        "gh",
        "api",
        "graphql",
        "-f",
        `query=${MUTATION.replaceAll("$id", "$t")}`,
        "-f",
        "unrelatedId=PRRT_9",
      ],
    ])
      expect(await runs(argv)).toMatch(REFUSED);
  });

  test("a node GitHub does not show, and one that is in no repository", async () => {
    install();
    const write = () =>
      runs(["gh", "api", "graphql", "-f", `query=${MUTATION}`, "-f", "id=X"]);
    homes(null);
    expect(await write()).toMatch(REFUSED);
    estate.nodes = [{ __typename: "User" }];
    expect(await write()).toMatch(REFUSED);
  });

  test("a variable that sends the work to another address", async () => {
    install();
    expect(
      await runs(["gh", "pr", "comment", "3"], {
        env: { GH_HOST: "ghe.example" },
      }),
    ).toMatch(REFUSED);
  });

  test("a tracker whose namespace no registry speaks for", async () => {
    install();
    const linear = answered({ data: {} });
    await expect(
      linearTransport("key", linear.fetch)("mutation { x }", {}),
    ).rejects.toThrow(REFUSED);
    const jira = answered({});
    await expect(
      jiraTransport(
        "https://example.atlassian.net",
        {
          lease: () =>
            Promise.resolve({ header: { ok: true, value: "Basic x" } }),
        } as never,
        jira.fetch,
      )({ method: "PUT", path: "issue/A-1" }),
    ).rejects.toThrow(REFUSED);
    expect([...linear.sent, ...jira.sent]).toEqual([]);
  });
});

describe("a REST address", () => {
  /** What a real server was asked for when the transport wrote to `path`; nothing when it was refused. */
  const arrived = async (path: string): Promise<string[]> => {
    const seen: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: ({ url }) => {
        seen.push(url.slice(new URL(url).origin.length));
        return Response.json({});
      },
    });
    const send = (url: string | URL | Request, init?: RequestInit) =>
      fetch(
        String(url).replace("https://api.github.com/", server.url.href),
        init,
      );
    try {
      await writer(send as typeof fetch).rest({
        method: "POST",
        path,
        body: {},
        ...call(),
      });
    } finally {
      await server.stop(true);
    }
    return seen;
  };
  const byGh = (path: string, ...args: string[]) =>
    runs(["gh", "api", "-X", "POST", ...args, path]);

  test.each([
    "repos/acme/app/issues/3/comments",
    "/repos/acme/app/pulls/3/comments?x=../y",
    "repos/acme/app/git/refs/heads/a-b_c~1",
    "repos/acme/app/issues/3/labels/two%20words",
  ])("in its plain form arrives as it was proven: %s", async (path) => {
    install();
    expect(await byGh(path)).toBe("sent");
    expect(await arrived(path)).toEqual([path.replace(/^\/?/, "/")]);
  });

  test.each([
    "repos/acme/app/../other/issues/3",
    "repos/acme/app/./issues/3",
    "repos/acme/app/..",
    "repos/acme/app/%2e%2E/other/issues/3",
    "repos/acme/app/.%2e/other/issues/3",
    "repos/acme/app/x%2f..%2F..%2fother",
    "repos/acme/app/..%5cother",
    "repos/acme/app/%252e%252e/other",
    "repos/acme/app/..\\other/issues/3",
    "repos/acme/app/.\t./other/issues/3",
    "repos/acme/app//issues/3",
    "repos/acme/app/issues/3#x",
    "repos/acme/app/labels/two words",
  ])("in another form is refused before the proof: %j", async (path) => {
    install();
    expect(await byGh(path)).toContain("isn't written in its plain form");
    expect(await arrived(path)).toEqual([]);
    expect(said.at(-1)).toContain("isn't written in its plain form");
    expect(estate.fake.requests).toEqual([]);
  });

  test("with two slashes before it is refused for gh, which keeps them", async () => {
    install();
    expect(await byGh("//repos/acme/app/issues/3")).toContain(
      "names no repository",
    );
  });

  test("on another host is refused, and a full one on GitHub is sent", async () => {
    install();
    const path = "repos/acme/app/issues/3/comments";
    expect(await byGh(`https://api.github.com/${path}`)).toBe("sent");
    expect(await byGh(path, "--hostname", "github.com")).toBe("sent");
    for (const sent of [
      byGh(`https://forge.example/api/v3/${path}`),
      byGh(`https://api.github.com@forge.example/${path}`),
      byGh(path, "--hostname", "forge.example"),
      byGh(path, "--hostname=forge.example"),
      runs([
        ...["gh", "api", "graphql", "--hostname", "forge.example"],
        ...["-f", `query=${MUTATION}`, "-f", "id=PRRT_1"],
      ]),
      runs([
        ...["gh", "api", "https://forge.example/api/graphql"],
        ...["-f", `query=${MUTATION}`, "-f", "id=PRRT_1"],
      ]),
    ])
      expect(await sent).toMatch(/is on another host|names no repository/);
  });
});

describe("beside a tracker that nothing can prove yet", () => {
  const TRACKERS: [string, string][] = [
    ["Linear", "issue_tracker:\n  adapter: linear\n  team: APP\n"],
    [
      "Jira",
      "issue_tracker:\n  adapter: jira\n  team: APP\n  jira:\n    site: https://example.atlassian.net\n",
    ],
    [
      "a project board",
      "issue_tracker:\n  github:\n    project: https://github.com/orgs/acme/projects/4\n",
    ],
  ];
  const configure = (text: string): void => {
    mkdirSync(join(dir, ".config"), { recursive: true });
    writeFileSync(join(dir, ".config", "jig.yaml"), text);
  };
  const inRepository = (...types: string[]): void => {
    estate.nodes = types.map((type) => ({
      __typename: type,
      repository: { nameWithOwner: "acme/app" },
    }));
  };
  const graphql = (mutation: string, input: string, ids: string[]) =>
    runs([
      ...["gh", "api", "graphql", "-f"],
      `query=mutation { ${mutation}(input: {${input}}) { clientMutationId } }`,
      ...ids,
    ]);
  const resolve = () => graphql("resolveReviewThread", 'threadId: "T_1"', []);
  const label = () =>
    graphql("addLabelsToLabelable", 'labelableId: "N_1", labelIds: $ids', [
      "-f",
      "ids=L_1",
    ]);
  const comment = () =>
    graphql("addComment", 'subjectId: "N_1", body: "x"', []);
  /** The writes that touch the repository and its pull requests only. */
  const REPOSITORY: [string, () => Promise<string>][] = [
    ["a push", () => runs(["git", "push", "origin", "HEAD"])],
    ["a new pull request", () => runs(["gh", "pr", "create", "--draft"])],
    [
      "a comment on a pull request",
      () =>
        runs(["gh", "api", "repos/acme/app/issues/3/comments", "-f", "body=x"]),
    ],
    [
      "a thread resolved",
      () => {
        inRepository("PullRequestReviewThread");
        return resolve();
      },
    ],
    ["a run started again", () => runs(["gh", "run", "rerun", "7"])],
    [
      "a review asked of a person",
      () => {
        inRepository("PullRequest", "User");
        return label();
      },
    ],
    [
      "a pull request's label",
      () => {
        inRepository("PullRequest", "Label");
        return label();
      },
    ],
  ];
  const TRACKER: [string, () => Promise<string>][] = [
    ["an issue edited", () => runs(["gh", "issue", "edit", "5"])],
    ["a command that no rule names", () => runs(["gh", "release", "create"])],
    ["a workflow started", () => runs(["gh", "workflow", "run", "ci.yml"])],
    ["a run deleted", () => runs(["gh", "run", "delete", "7"])],
    ["a repository's label", () => runs(["gh", "label", "create", "bug"])],
    ...[
      "issues",
      "issues?x=1",
      "issues/5/sub_issues",
      "issues/5/dependencies/blocked_by",
      "labels",
      "labels/bug",
      "milestones/2",
      "import/issues",
      "dispatches",
      "actions/workflows/ci.yml/dispatches",
    ].map((route): [string, () => Promise<string>] => [
      `REST to ${route}`,
      () => runs(["gh", "api", `repos/acme/app/${route}`, "-f", "name=x"]),
    ]),
    ["a board's item", () => runs(["gh", "project", "item-edit", "--id", "I"])],
    [
      "a comment on an issue",
      () => {
        inRepository("Issue");
        return comment();
      },
    ],
    [
      "an issue's label",
      () => {
        inRepository("Issue", "Label");
        return label();
      },
    ],
    [
      "a write that names an issue beside a pull request",
      () => {
        inRepository("PullRequest", "Issue");
        return label();
      },
    ],
    [
      "a write that names a milestone beside a pull request",
      () => {
        inRepository("PullRequest", "Milestone");
        return label();
      },
    ],
    [
      "a label alone",
      () => {
        inRepository("Label");
        return comment();
      },
    ],
    [
      "a comment that may be an issue's",
      () => {
        inRepository("IssueComment");
        return comment();
      },
    ],
  ];

  describe.each(TRACKERS)("%s", (_tracker, config) => {
    beforeEach(() => configure(config));

    test.each(REPOSITORY)(
      "%s is sent, until a hub manages the repository",
      async (_, write) => {
        install();
        expect(await write()).toBe("sent");
        becomesManaged();
        expect(await write()).toContain("it is managed by a hub");
      },
    );

    test.each(TRACKER)("%s is refused", async (_, write) => {
      install();
      expect(await write()).toMatch(
        /^authority-unverified: .*(?:another tracker's namespace|a board unmanaged yet)/,
      );
    });
  });

  test.each([
    "issues/3",
    "issues/3?x=1",
    "issues/3/labels",
    "issues/3/labels/bug",
    "issues/comments/31",
    "issues/comments/31/reactions",
    "pulls/3/comments",
    "code-scanning/alerts/4",
    "actions/runs/7/rerun-failed-jobs",
  ])("REST to %s, which may be a pull request's, is sent", async (route) => {
    configure(TRACKERS[0]?.[1] ?? "");
    install();
    expect(
      await runs(["gh", "api", `repos/acme/app/${route}`, "-f", "body=x"]),
    ).toBe("sent");
  });

  test("an issue repository the configuration names is still proven for a push", async () => {
    configure("issue_tracker:\n  github:\n    repository: acme/issues\n");
    install();
    expect(await runs(["git", "push"])).toContain("github.com/acme/issues");
  });

  test("a tracker setting that cannot be read refuses a push", async () => {
    configure("issue_tracker: linear\n");
    install();
    expect(await runs(["git", "push"])).toContain("is not a mapping");
  });

  test.each([
    "project item-edit --id I",
    "pr edit 3 --add-project Board",
    "pr edit 3 --remove-project=Board",
    "pr create --project Board",
    "pr create -p Board",
    "pr create -dpBoard",
    "issue create -p Board",
    "api -XPOST repos/acme/app/projects",
    "api -XDELETE repos/acme/app/projects/4?x=1",
    // Here gh reads "--body" and "--title" as values, and then the option.
    "pr edit 3 --milestone --body --add-project Board",
    "pr edit 3 --title --body --add-project Board",
  ])("a board's change is refused everywhere: gh %s", async (command) => {
    install();
    expect(await runs(["gh", ...command.split(" ")])).toContain(
      "nothing can prove a board unmanaged yet",
    );
  });

  test.each([
    "pr comment 3 --body -please",
    "pr comment 3 -b --project",
    "pr edit 3 --title -p --body -p",
    "pr create --draft=true --title One --body --add-project",
  ])(
    "a text that looks like a board's option is sent: gh %s",
    async (command) => {
      install();
      expect(await runs(["gh", ...command.split(" ")])).toBe("sent");
    },
  );

  test("a board can still be read", async () => {
    install();
    expect(await runs(["gh", "project", "item-list", "4"])).toBe("sent");
  });
});

describe("a run that jig run started", () => {
  beforeEach(() => {
    seed(
      registry,
      [{ ...trees[1], "repos/1002.json": recordText(UNMANAGED) }],
      head(),
    );
  });

  const launched = async (pull?: number): Promise<string> => {
    const proof = await provenTargets(
      [
        {
          host: "github.com",
          owner: "acme",
          name: "app",
          ...(pull === undefined ? {} : { pull }),
        },
      ],
      () => ({
        ok: true,
        value: { github: estate.github(), stated: estate.stated() },
      }),
    );
    if (!proof.ok) throw new Error(proof.reason);
    return writtenProof(proof.value);
  };

  test("publishes to the repository that was proven at its start", async () => {
    install({ [LAUNCH_PROOF]: await launched() });
    expect(await runs(["git", "push"])).toBe("sent");
  });

  test("refuses a repository whose slug now identifies another unmanaged repository", async () => {
    install({ [LAUNCH_PROOF]: await launched() });
    estate.repositories.shift();
    estate.repository("app", 1002);
    expect(await runs(["git", "push"])).toContain("is not what it was");
  });

  test("each child of a local run refuses a destination absent from the launch proof", async () => {
    const initialProof = await launched();
    estate.repository("archive", 1002);
    for (let invocation = 0; invocation < 2; invocation++) {
      install({ [LAUNCH_PROOF]: initialProof });
      expect(
        await runs(["gh", "pr", "comment", "7", "--repo", "acme/archive"]),
      ).toContain("was not proven at launch");
    }
  });

  test("is refused when that repository is another one by now", async () => {
    estate.parents.set("acme/app", "acme/parent");
    estate.repository("parent", 1002);
    const proof = await launched();
    estate.parents.delete("acme/app");
    install({ [LAUNCH_PROOF]: proof });
    expect(await runs(["git", "push"])).toContain("is not what it was");
    install({ [LAUNCH_PROOF]: "{" });
    expect(await runs(["git", "push"])).toContain("cannot be read");
  });

  test("publishes after rechecking the unchanged pull request from launch", async () => {
    install({ [LAUNCH_PROOF]: await launched(3) });
    expect(await runs(["git", "push"])).toBe("sent");
    expect(
      estate.fake.requests.filter(
        ({ route }) => route === "repos/acme/app/pulls/3",
      ),
    ).toHaveLength(2);
  });
  test("refuses after the pull request's head repository changes", async () => {
    install({ [LAUNCH_PROOF]: await launched(3) });
    estate.repository("fork", 1002);
    estate.heads.set(3, "acme/fork");
    expect(await runs(["git", "push"])).toContain("pull request head changed");
  });
});
