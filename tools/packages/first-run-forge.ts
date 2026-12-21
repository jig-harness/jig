// Scope: one GitHub repository on a loopback address, with the same URLs as a
// server of its own: the REST API the publisher asks, and git over HTTP in
// front of a bare repository on this disk.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { unshimmedGit } from "../../lib/test-helpers/unshimmed-git.ts";

const GIT = unshimmedGit() ?? "git";

const ENV = {
  PATH: "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "Owner",
  GIT_AUTHOR_EMAIL: "owner@example.test",
  GIT_COMMITTER_NAME: "Owner",
  GIT_COMMITTER_EMAIL: "owner@example.test",
};

function git(cwd: string, ...args: string[]): string {
  const ran = Bun.spawnSync([GIT, ...args], { cwd, env: ENV });
  expectSpawnExit(ran, 0, `git ${args[0]}`);
  return ran.stdout.toString().trim();
}

interface Pull {
  readonly number: number;
  readonly draft: boolean;
  readonly title: string;
  readonly body: string;
  readonly head: string;
  readonly base: string;
}

/** What happens after the forge did something and before it says so. */
type Hook = () => Promise<void> | void;

/** Git's own server side of one request, as a web server would run it. */
async function gitBackend(root: string, request: Request): Promise<Response> {
  const { pathname, search } = new URL(request.url);
  const child = Bun.spawn([GIT, "http-backend"], {
    env: {
      ...ENV,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: "1",
      REMOTE_USER: "jig",
      PATH_INFO: pathname,
      QUERY_STRING: search.slice(1),
      REQUEST_METHOD: request.method,
      CONTENT_TYPE: request.headers.get("content-type") ?? "",
      HTTP_CONTENT_ENCODING: request.headers.get("content-encoding") ?? "",
      GIT_PROTOCOL: request.headers.get("git-protocol") ?? "",
    },
    stdin: await request.bytes(),
    stdout: "pipe",
    stderr: "inherit",
  });
  const answer = Buffer.from(await child.stdout.bytes());
  await child.exited;
  const at = answer.indexOf("\r\n\r\n");
  const headers = new Headers();
  for (const line of answer.subarray(0, at).toString().split("\r\n")) {
    const [name = "", value = ""] = line.split(/: (.*)/s);
    headers.set(name, value);
  }
  const status = Number(headers.get("status")?.split(" ")[0] ?? 200);
  headers.delete("status");
  return new Response(answer.subarray(at + 4), { status, headers });
}

export function openForge(root: string, repo: string, token: string) {
  const bare = join(root, `${repo}.git`);
  mkdirSync(bare, { recursive: true });
  git(bare, "init", "--quiet", "--bare", "--initial-branch=main");
  const clone = join(root, "clone");
  git(root, "clone", "--quiet", bare, clone);
  git(clone, "checkout", "--quiet", "-B", "main");
  writeFileSync(join(clone, "README.md"), "The sample.\n");
  git(clone, "add", "README.md");
  git(clone, "commit", "--quiet", "-m", "base");
  git(clone, "push", "--quiet", "origin", "main");

  /** A checkout of a branch that belongs to neither the host nor the agent. */
  const person = join(root, "person");
  git(root, "clone", "--quiet", bare, person);
  function at(branch: string) {
    git(person, "fetch", "--quiet", "origin");
    git(person, "checkout", "--quiet", "--detach", `origin/${branch}`);
    return person;
  }

  const state = {
    pulls: [] as Pull[],
    /** How many pushes arrived. */
    pushes: 0,
    /** Lose the next push before anything of it is done. */
    losesPush: false,
    /** Whether a token is the publisher's. */
    isKnown: (given: string) => given === token,
    /** Refuse the publisher's token. */
    refusesToken: false,
    hidePulls: false,
    recordedBase: undefined as string | undefined,
    beforePush: (() => undefined) as () =>
      | boolean
      | undefined
      | Promise<boolean | undefined>,
    afterPush: (() => undefined) as Hook,
    afterPull: (() => undefined) as Hook,
    beforePullRead: (() => undefined) as Hook,
    beforeRoundRead: (() => undefined) as Hook,
    /** What answers about the review of a pull request. */
    graphql: undefined as ((request: Request) => Promise<Response>) | undefined,
    /** What answers about issues and about one pull request. */
    tracker: undefined as
      | ((request: Request, path: string) => Promise<Response | undefined>)
      | undefined,
  };
  const shown = (pull: Pull) => ({
    number: pull.number,
    body: pull.body,
    title: pull.title,
    state: "open",
    labels: [],
    head: {
      ref: pull.head,
      sha: git(bare, "rev-parse", pull.head),
      repo: { full_name: repo },
    },
    base: {
      ref: pull.base,
      sha: state.recordedBase ?? git(bare, "rev-parse", pull.base),
    },
  });

  async function rest(request: Request, path: string, search: string) {
    if (path === `/repos/${repo}`)
      return Response.json({ full_name: repo, default_branch: "main" });
    const told = await state.tracker?.(
      request,
      path.slice(`/repos/${repo}`.length),
    );
    if (told) return told;
    const pull = state.pulls.find(
      ({ number }) => path === `/repos/${repo}/pulls/${number}`,
    );
    if (pull && request.method === "GET") {
      await state.beforeRoundRead();
      return Response.json(shown(pull));
    }
    if (path !== `/repos/${repo}/pulls`)
      return Response.json({}, { status: 404 });
    if (request.method === "GET") {
      await state.beforePullRead();
      if (state.hidePulls) return Response.json([]);
      const head = new URLSearchParams(search).get("head");
      const [owner] = repo.split("/");
      return Response.json(
        state.pulls
          .filter((pull) => `${owner}:${pull.head}` === head)
          .map(shown),
      );
    }
    const asked = (await request.json()) as Omit<Pull, "number">;
    const opened = { ...asked, number: state.pulls.length + 41 };
    state.pulls.push(opened);
    await state.afterPull();
    return Response.json(shown(opened), { status: 201 });
  }

  /** The token of a request, which git sends as a password. */
  function tokenOf(authorization: string | null): string {
    const [scheme, value = ""] = (authorization ?? "").split(" ");
    return scheme === "Basic"
      ? Buffer.from(value, "base64").toString().replace("x-access-token:", "")
      : value;
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 120,
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      const given = tokenOf(request.headers.get("authorization"));
      if (!state.isKnown(given) || state.refusesToken)
        return Response.json({}, { status: 401 });
      if (pathname.startsWith("/api/v3/"))
        return await rest(request, pathname.slice("/api/v3".length), search);
      if (pathname === "/api/graphql" && state.graphql)
        return await state.graphql(request);
      const isPush = pathname.endsWith("/git-receive-pack");
      if (isPush && state.losesPush) {
        state.losesPush = false;
        return new Response("", { status: 502 });
      }
      if (isPush && (await state.beforePush()) === false)
        return new Response("", { status: 502 });
      const answer = await gitBackend(root, request);
      if (isPush) {
        state.pushes += 1;
        await state.afterPush();
      }
      return answer;
    },
  });

  return Object.assign(state, {
    server: `http://127.0.0.1:${server.port}`,
    clone,
    baseSha: git(clone, "rev-parse", "HEAD"),
    /** A patch of the agent's, against a branch. */
    patchOf(text: string, branch = "main") {
      const own = at(branch);
      writeFileSync(join(own, "README.md"), text);
      const patch = `${git(own, "diff")}\n`;
      git(own, "checkout", "--quiet", "--", "README.md");
      return patch;
    },
    fork(branch: string, text: string) {
      const own = at("main");
      writeFileSync(join(own, "README.md"), text);
      git(own, "add", "README.md");
      git(own, "commit", "--quiet", "-m", "integration base");
      git(own, "push", "--quiet", "origin", `HEAD:refs/heads/${branch}`);
      return git(own, "rev-parse", "HEAD");
    },
    /** Somebody else's commit on a branch. Nobody is told of it. */
    commit(branch: string, text: string, path = "NOTES.md") {
      const own = at(branch);
      mkdirSync(dirname(join(own, path)), { recursive: true });
      writeFileSync(join(own, path), text);
      git(own, "add", path);
      git(own, "commit", "--quiet", "-m", "A person's change");
      git(own, "push", "--quiet", "origin", `HEAD:refs/heads/${branch}`);
      return git(own, "rev-parse", "HEAD");
    },
    /** A person merges a branch, as GitHub's two buttons do. */
    merge(branch: string, how: "merge" | "squash", base = "main") {
      const own = at(base);
      const from = `origin/${branch}`;
      if (how === "merge")
        git(own, "merge", "--quiet", "--no-ff", "-m", `Merge ${branch}`, from);
      else {
        git(own, "merge", "--quiet", "--squash", from);
        git(own, "commit", "--quiet", "-m", `All of ${branch}`);
      }
      git(own, "push", "--quiet", "origin", `HEAD:refs/heads/${base}`);
      return git(own, "rev-parse", "HEAD");
    },
    /** And takes a squashed one back. */
    revert(sha: string) {
      const own = at("main");
      git(own, "revert", "--no-edit", sha);
      git(own, "push", "--quiet", "origin", "HEAD:refs/heads/main");
      return git(own, "rev-parse", "HEAD");
    },
    /** Name the clone's origin as the host's checkout does. Git on this
     * machine finds it on this disk. */
    originIs(url: string) {
      git(clone, "remote", "set-url", "origin", url);
      git(clone, "config", `url.${bare}.insteadOf`, url);
    },
    replaceBranch: (branch: string, commit?: string) =>
      git(
        bare,
        "update-ref",
        ...(commit
          ? [`refs/heads/${branch}`, commit]
          : ["-d", `refs/heads/${branch}`]),
      ),
    head: (branch: string) => git(bare, "rev-parse", branch),
    /** Whether GitHub could not merge the branch into `main`. */
    conflicts: (branch: string, base = "main") =>
      Bun.spawnSync([GIT, "merge-tree", "--write-tree", base, branch], {
        cwd: bare,
        env: ENV,
      }).exitCode === 1,
    branches: () =>
      git(bare, "for-each-ref", "--format=%(refname:short)", "refs/heads")
        .split("\n")
        .filter((branch) => branch !== "main"),
    show: (...args: string[]) => git(bare, "show", ...args),
    stop: () => server.stop(true),
  });
}

export type Forge = ReturnType<typeof openForge>;
