import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { budgetGovernor, memoryBudgetStore } from "../outbound/budget.ts";
import {
  directFetchEnabled,
  parseDirectApiCall,
  resetDirectFetchAuthCache,
  withDirectGhFetch,
} from "../outbound/gh-direct-fetch.ts";
import {
  githubCredential,
  setForgeGovernor,
  splitHeaders,
} from "../outbound/github-budget.ts";
import { type GhRun, ghRunFailure } from "../outbound/github.ts";
import { type CallRecord, withLedgerWriter } from "../outbound/ledger.ts";
import { traceGhRunner, unheldForm } from "../trace.ts";
import {
  reasonOf,
  type Serve,
  type TransportUnderTest,
  transportContract,
} from "./outbound-transport-contract.ts";

afterEach(() => {
  setForgeGovernor(null);
  resetDirectFetchAuthCache();
});

type Run = GhRun & {
  stdout: string;
  bufferExceeded?: boolean;
  spawnFailed?: boolean;
};

interface Opts {
  env?: Record<string, string | undefined>;
  cwd?: string;
  stdin?: string;
  stdout?: "pipe" | "inherit" | "ignore";
  stderr?: "pipe" | "inherit" | "ignore";
  timeoutSec?: number;
  deadlineAt?: number;
  maxBufferBytes?: number;
  signal?: AbortSignal;
  onSpawn?: (handle: {
    pid?: number;
    exited: Promise<void>;
    stop(): Promise<boolean>;
  }) => void;
}

const CONTRACT_ENV = {
  GH_TOKEN: "contract-direct-fetch-token",
  JIG_GITHUB_TRANSPORT: "fetch",
};

function makeFetchFromServe(serve: Serve): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url,
    );
    const route = `${url.pathname.replace(/^\/+/, "")}${url.search}`;
    const reply = serve(route);
    if ("network" in reply) {
      throw new TypeError("socket hang up");
    }
    const status = reply.status;
    return new Response(status === 304 ? null : (reply.body ?? ""), {
      status,
      statusText: reasonOf(status),
      headers: reply.headers ?? {},
    });
  }) as unknown as typeof fetch;
}

transportContract(
  "the direct HTTP gh transport",
  (serve): TransportUnderTest => {
    const store = memoryBudgetStore();
    setForgeGovernor(budgetGovernor(store, { share: () => null }));
    const records: CallRecord[] = [];
    let cliSpawns = 0;
    const wrapped = withDirectGhFetch<Run, Opts>(async () => {
      cliSpawns += 1;
      throw new Error("CLI fallback should not run for eligible REST reads");
    }, makeFetchFromServe(serve));
    const held = traceGhRunner<Run, Opts>(
      wrapped,
      () => 10,
      { env: CONTRACT_ENV },
      (failure) => ({
        code: 1,
        stdout: "",
        stderr: failure.reason,
        timedOut: false,
        held: failure,
      }),
    );
    const run = unheldForm(held) ?? held;
    const ledgered = (args: string[]) =>
      withLedgerWriter(
        (record) => records.push(record),
        () => run(args, { env: CONTRACT_ENV }),
      );

    return {
      credential: githubCredential(CONTRACT_ENV),
      store,
      records,
      async get(path, kept) {
        const r = await ledgered([
          "api",
          "-i",
          ...(kept === undefined ? [] : ["-H", `If-None-Match: ${kept.etag}`]),
          path,
        ]);
        expect(cliSpawns).toBe(0);
        const failure = ghRunFailure(r);
        const { headers, body } = splitHeaders(r.stdout);
        const status = Number(
          /^HTTP\/\S+\s+(\d{3})/.exec(r.stdout)?.[1] ?? "0",
        );
        const notModified = failure === null && status === 304;
        return {
          failure,
          body:
            failure !== null
              ? null
              : notModified
                ? (kept?.body ?? null)
                : headers === null
                  ? r.stdout
                  : body,
          notModified,
        };
      },
      async pages(path) {
        const r = await ledgered(["api", "--paginate", path]);
        expect(cliSpawns).toBe(0);
        const failure = ghRunFailure(r);
        return {
          failure,
          items: failure === null ? (JSON.parse(r.stdout) as unknown[]) : [],
        };
      },
    };
  },
);

describe("gh-direct-fetch integration over real loopback HTTP", () => {
  it("handles REST 200/304, Link pagination, GraphQL queries, and falls back on mutations and --jq", async () => {
    const received: Array<{
      method: string;
      path: string;
      auth: string | null;
      ifNoneMatch: string | null;
      body: string;
    }> = [];

    const server: ReturnType<typeof Bun.serve> = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req): Promise<Response> {
        const url = new URL(req.url);
        const body = req.method === "POST" ? await req.text() : "";
        received.push({
          method: req.method,
          path: `${url.pathname}${url.search}`,
          auth: req.headers.get("authorization"),
          ifNoneMatch: req.headers.get("if-none-match"),
          body,
        });
        if (url.pathname === "/repos/acme/widgets/pulls/7") {
          if (req.headers.get("if-none-match") === '"etag-7"') {
            return new Response(null, {
              status: 304,
              headers: { etag: '"etag-7"' },
            });
          }
          return Response.json(
            { number: 7, state: "open" },
            { headers: { etag: '"etag-7"', "x-ratelimit-remaining": "4999" } },
          );
        }
        if (url.pathname === "/repos/acme/widgets/issues") {
          const page = url.searchParams.get("page") ?? "1";
          if (page === "1") {
            return Response.json([{ id: 1 }, { id: 2 }], {
              headers: {
                link: `<http://127.0.0.1:${server.port}/repos/acme/widgets/issues?per_page=100&page=2>; rel="next"`,
              },
            });
          }
          return Response.json([{ id: 3 }]);
        }
        if (url.pathname === "/graphql") {
          const payload = JSON.parse(body) as {
            query: string;
            variables?: Record<string, unknown>;
          };
          if (payload.query.includes("triggerError")) {
            return Response.json({
              data: null,
              errors: [{ type: "NOT_FOUND", message: "missing PR" }],
            });
          }
          return Response.json({
            data: { echoed: payload.variables ?? {} },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    try {
      const cliCalls: string[][] = [];
      const env = {
        GH_TOKEN: "live-loopback-token",
        JIG_GITHUB_TRANSPORT: "fetch",
        JIG_GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
      };
      const held = traceGhRunner<Run, Opts>(
        async (argv) => {
          cliCalls.push(argv);
          return {
            code: 0,
            stdout: `cli:${argv.join(" ")}`,
            stderr: "",
            timedOut: false,
          };
        },
        () => 10,
        { env },
        (failure) => ({
          code: 1,
          stdout: "",
          stderr: failure.reason,
          timedOut: false,
          held: failure,
        }),
        true,
      );
      const run = unheldForm(held) ?? held;

      // 1. REST conditional GET -> 200 then 304 without touching CLI.
      const first = await run(["api", "-i", "repos/acme/widgets/pulls/7"], {
        env,
      });
      expect(first.code).toBe(0);
      expect(first.stdout).toContain("HTTP/2.0 200");
      expect(first.stdout).toContain('"number":7');
      const second = await run(
        [
          "api",
          "-i",
          "-H",
          'If-None-Match: "etag-7"',
          "repos/acme/widgets/pulls/7",
        ],
        { env },
      );
      expect(second.code).toBe(1);
      expect(second.stdout).toContain("HTTP/2.0 304");
      expect(second.stderr).toContain("304");
      expect(cliCalls).toHaveLength(0);

      // 2. REST pagination over real Link header without touching CLI.
      const paged = await run(
        ["api", "--paginate", "repos/acme/widgets/issues"],
        { env },
      );
      expect(paged.code).toBe(0);
      expect(JSON.parse(paged.stdout)).toEqual([
        { id: 1 },
        { id: 2 },
        { id: 3 },
      ]);
      expect(cliCalls).toHaveLength(0);

      // 3. GraphQL read query with typed -F coercion and GraphQL error mapping.
      const gql = await run(
        [
          "api",
          "graphql",
          "-f",
          "query=query($n:Int!,$flag:Boolean){ viewer { login } }",
          "-F",
          "n=42",
          "-F",
          "flag=true",
          "-f",
          "raw=42",
        ],
        { env },
      );
      expect(gql.code).toBe(0);
      expect(JSON.parse(gql.stdout)).toEqual({
        data: { echoed: { n: 42, flag: true, raw: "42" } },
      });

      const gqlErr = await run(["api", "graphql", "--input", "-"], {
        env,
        stdin: JSON.stringify({ query: "query { triggerError }" }),
      });
      expect(gqlErr.code).toBe(1);
      expect(gqlErr.stderr).toContain("not found");
      expect(ghRunFailure(gqlErr)?.code).toBe("not-found");
      expect(cliCalls).toHaveLength(0);

      // 4. Mutations, --jq, REST POST, and non-api commands fall back cleanly to CLI.
      const mut = await run(
        [
          "api",
          "graphql",
          "-f",
          'query=mutation { resolveReviewThread(input:{threadId:"t1"}) { thread { id } } }',
        ],
        { env },
      );
      expect(mut.stdout).toStartWith("cli:");
      const jqRead = await run(
        ["api", "repos/acme/widgets/pulls/7", "--jq", ".state"],
        { env },
      );
      expect(jqRead.stdout).toStartWith("cli:");
      const restPost = await run(
        [
          "api",
          "-X",
          "POST",
          "repos/acme/widgets/issues/7/comments",
          "-f",
          "body=hi",
        ],
        { env },
      );
      expect(restPost.stdout).toStartWith("cli:");
      expect(cliCalls).toHaveLength(3);
      expect(received[0]?.auth).toBe("Bearer live-loopback-token");
    } finally {
      server.stop(true);
    }
  });

  it("caches gh auth token across concurrent calls, reports a 401 without a second request, and falls back when auth fails", async () => {
    let activeToken = "token-v1";
    let authCalls = 0;
    let authFail = false;

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        if (req.headers.get("authorization") !== `Bearer ${activeToken}`) {
          return Response.json({ message: "Bad credentials" }, { status: 401 });
        }
        return Response.json({ ok: true });
      },
    });

    const configDir = mkdtempSync(join(tmpdir(), "gh-direct-auth-"));
    try {
      const env = {
        GH_CONFIG_DIR: configDir,
        JIG_GITHUB_TRANSPORT: "fetch",
        JIG_GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
      };
      const cliFallbacks: string[][] = [];
      const wrapped = withDirectGhFetch<Run, Opts>(async (argv) => {
        if (argv[0] === "auth" && argv[1] === "token") {
          authCalls += 1;
          await Bun.sleep(15);
          if (authFail) {
            return {
              code: 1,
              stdout: "",
              stderr: "not logged in\n",
              timedOut: false,
            };
          }
          return {
            code: 0,
            stdout: `${activeToken}\n`,
            stderr: "",
            timedOut: false,
          };
        }
        cliFallbacks.push(argv);
        return { code: 0, stdout: "cli-fallback", stderr: "", timedOut: false };
      });

      // Concurrent reads coalesce into a single `gh auth token` call.
      const [a, b, c] = await Promise.all([
        wrapped(["api", "repos/acme/widgets/pulls/1"], { env }),
        wrapped(["api", "repos/acme/widgets/pulls/2"], { env }),
        wrapped(["api", "repos/acme/widgets/pulls/3"], { env }),
      ]);
      expect([a.code, b.code, c.code]).toEqual([0, 0, 0]);
      expect(authCalls).toBe(1);

      // A rotated token answers 401: one admitted request, no in-flight retry.
      activeToken = "token-v2";
      const stale = await wrapped(["api", "repos/acme/widgets/pulls/4"], {
        env,
      });
      expect(stale.code).toBe(1);
      expect(stale.stderr).toContain("Bad credentials");
      expect(authCalls).toBe(1);

      // The stale token was forgotten, so the next call probes again.
      const recovered = await wrapped(["api", "repos/acme/widgets/pulls/5"], {
        env,
      });
      expect(recovered.code).toBe(0);
      expect(authCalls).toBe(2);

      // Failed `gh auth token` falls back cleanly to CLI.
      resetDirectFetchAuthCache();
      authFail = true;
      const fallback = await wrapped(["api", "repos/acme/widgets/pulls/6"], {
        env,
      });
      expect(fallback.stdout).toBe("cli-fallback");
      expect(cliFallbacks).toHaveLength(1);
    } finally {
      server.stop(true);
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  it("refuses off-origin URLs, enforces maxBufferBytes, and honours onSpawn cancellation", async () => {
    const server: ReturnType<typeof Bun.serve> = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req): Promise<Response> {
        const url = new URL(req.url);
        if (url.pathname === "/big") {
          return new Response("x".repeat(4096), { status: 200 });
        }
        if (url.pathname === "/slow") {
          await Bun.sleep(5_000);
          return Response.json({ late: true });
        }
        return Response.json({ ok: true });
      },
    });
    try {
      const env = {
        GH_TOKEN: "guard-token",
        JIG_GITHUB_TRANSPORT: "fetch",
        JIG_GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
      };
      const wrapped = withDirectGhFetch<Run, Opts>(async () => {
        throw new Error("should not call CLI");
      });

      // Off-origin URL is refused instead of forwarding the token.
      const offOrigin = await wrapped(
        ["api", "https://evil.example.test/repos/acme/widgets"],
        { env },
      );
      expect(offOrigin.code).toBe(1);
      expect(offOrigin.stderr).toContain("off-origin");

      // Buffer cap aborts oversized responses.
      const big = await wrapped(["api", "big"], { env, maxBufferBytes: 128 });
      expect(big.code).toBe(1);
      expect(big.bufferExceeded).toBe(true);

      // onSpawn.stop() cancels an in-flight request immediately.
      let resolveStop!: (stop: () => Promise<boolean>) => void;
      const spawned = new Promise<() => Promise<boolean>>((r) => {
        resolveStop = r;
      });
      const pending = wrapped(["api", "slow"], {
        env,
        timeoutSec: 10,
        onSpawn(handle) {
          resolveStop(() => handle.stop());
        },
      });
      const stopHandle = await spawned;
      await stopHandle();
      const stopped = await pending;
      expect(stopped.code).toBe(1);
      expect(stopped.timedOut).toBe(false);
    } finally {
      server.stop(true);
    }
  });

  it("refuses a non-loopback API override and any redirect that cannot be governed as its own request", async () => {
    const cliCalls: string[][] = [];
    const wrapped = withDirectGhFetch<Run, Opts>(async (argv) => {
      cliCalls.push(argv);
      return { code: 0, stdout: "cli-fallback", stderr: "", timedOut: false };
    });

    // A test seam is loopback only: another host never receives the token,
    // and the call is left to the CLI.
    const nonLoopback = await wrapped(["api", "repos/acme/widgets/pulls/1"], {
      env: {
        GH_TOKEN: "override-token",
        JIG_GITHUB_TRANSPORT: "fetch",
        JIG_GITHUB_API_URL: "https://evil.example.test",
      },
    });
    expect(nonLoopback.stdout).toBe("cli-fallback");
    expect(cliCalls).toHaveLength(1);

    const requested: string[] = [];
    const fetchStub = (async (input: string | URL | Request) => {
      const url = new URL(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url,
      );
      requested.push(url.href);
      if (url.pathname === "/start" || url.pathname === "/away") {
        return new Response(null, {
          status: 302,
          headers: {
            location:
              url.pathname === "/away"
                ? "https://evil.example.test/x"
                : "/target",
          },
        });
      }
      return Response.json({ ok: true });
    }) as unknown as typeof fetch;
    const env = {
      GH_TOKEN: "redirect-token",
      JIG_GITHUB_TRANSPORT: "fetch",
      JIG_GITHUB_API_URL: "http://127.0.0.1:4444",
    };
    const redirecting = withDirectGhFetch<Run, Opts>(async () => {
      throw new Error("should not call CLI");
    }, fetchStub);

    // One admitted call sends exactly one HTTP request: a same-origin
    // redirect is refused rather than followed, so it cannot spend a second
    // request under the first one's budget and ledger row.
    const sameOrigin = await redirecting(["api", "start"], { env });
    expect(sameOrigin.code).toBe(1);
    expect(sameOrigin.stderr).toContain("redirect cannot be governed");
    expect(requested).toEqual(["http://127.0.0.1:4444/start"]);

    const offOrigin = await redirecting(["api", "away"], { env });
    expect(offOrigin.code).toBe(1);
    expect(offOrigin.stderr).toContain("redirect cannot be governed");
    expect(requested).not.toContain("https://evil.example.test/x");
    expect(requested).toEqual([
      "http://127.0.0.1:4444/start",
      "http://127.0.0.1:4444/away",
    ]);
  });

  it("shares one deadline across the token probe and the request", async () => {
    const abortable = async (
      init: RequestInit | undefined,
      ms: number,
    ): Promise<Response> => {
      const signal = init?.signal;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, ms);
        const abort = () => {
          clearTimeout(timer);
          reject(new DOMException("aborted", "AbortError"));
        };
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
      });
      return Response.json({ ok: true });
    };
    const wrapped = withDirectGhFetch<Run, Opts>(
      async (argv) => {
        if (argv[0] === "auth" && argv[1] === "token") {
          await Bun.sleep(600);
          return {
            code: 0,
            stdout: "deadline-token\n",
            stderr: "",
            timedOut: false,
          };
        }
        throw new Error("should not call CLI");
      },
      (async (_input: string | URL | Request, init?: RequestInit) =>
        abortable(init, 600)) as unknown as typeof fetch,
    );
    const configDir = mkdtempSync(join(tmpdir(), "gh-direct-deadline-"));
    try {
      const env = {
        GH_CONFIG_DIR: configDir,
        JIG_GITHUB_TRANSPORT: "fetch",
        JIG_GITHUB_API_URL: "http://127.0.0.1:4444",
      };
      // The probe (600 ms) and the request (600 ms) together exceed the 1 s
      // call budget: the request is cancelled at the same deadline, not given
      // a fresh one.
      const result = await wrapped(["api", "repos/acme/widgets/pulls/8"], {
        env,
        timeoutSec: 1,
      });
      expect(result.timedOut).toBe(true);
      expect(result.code).toBe(124);
    } finally {
      rmSync(configDir, { recursive: true, force: true });
      resetDirectFetchAuthCache();
    }
  });

  it("gives the CLI fallback only the budget the token probe left", async () => {
    let fallbackTimeout: number | undefined;
    const wrapped = withDirectGhFetch<Run, Opts>(async (argv, opts) => {
      if (argv[0] === "auth" && argv[1] === "token") {
        await Bun.sleep(1_200);
        return { code: 1, stdout: "", stderr: "nope\n", timedOut: false };
      }
      fallbackTimeout = opts.timeoutSec;
      return { code: 0, stdout: "cli-fallback", stderr: "", timedOut: false };
    });
    const configDir = mkdtempSync(join(tmpdir(), "gh-direct-budget-"));
    try {
      const env = {
        GH_CONFIG_DIR: configDir,
        JIG_GITHUB_TRANSPORT: "fetch",
        JIG_GITHUB_API_URL: "http://127.0.0.1:4444",
      };
      const result = await wrapped(["api", "repos/acme/widgets/pulls/9"], {
        env,
        timeoutSec: 5,
      });
      expect(result.stdout).toBe("cli-fallback");
      expect(fallbackTimeout).toBeLessThan(5);
      expect(fallbackTimeout).toBeGreaterThan(0);
    } finally {
      rmSync(configDir, { recursive: true, force: true });
      resetDirectFetchAuthCache();
    }
  });

  it("resolves a fresh origin before parsing, so placeholders expand without a synchronous probe", async () => {
    const root = mkdtempSync(join(tmpdir(), "gh-direct-origin-"));
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    const git = (args: string[]): void => {
      const out = Bun.spawnSync(["git", ...args], {
        cwd: repo,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(out.exitCode).toBe(0);
    };
    git(["init", "-q", "-b", "main"]);
    git(["remote", "add", "origin", "git@github.com:acme/renamed.git"]);
    let requested: string | undefined;
    const wrapped = withDirectGhFetch<Run, Opts>(
      async () => {
        throw new Error("should not call CLI");
      },
      (async (input: string | URL | Request) => {
        requested = String(input);
        return Response.json({ ok: true });
      }) as unknown as typeof fetch,
    );
    try {
      const result = await wrapped(["api", "repos/{owner}/{repo}/pulls/1"], {
        env: {
          GH_TOKEN: "placeholder-token",
          JIG_GITHUB_TRANSPORT: "fetch",
          JIG_GITHUB_API_URL: "http://127.0.0.1:4444",
        },
        cwd: repo,
        timeoutSec: 5,
      });
      expect(result.stdout).toContain("ok");
      // The fresh read answered from this invocation's Git context, and the
      // parser expanded the placeholder from it.
      expect(requested).toBe(
        "http://127.0.0.1:4444/repos/acme/renamed/pulls/1",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("bounds an unresolved placeholder origin by the call deadline and starts no fallback once it is spent", async () => {
    const root = mkdtempSync(join(tmpdir(), "gh-direct-slow-origin-"));
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    writeFakeProgram(join(bin, "git"), "#!/usr/bin/env bash\nsleep 5\n");
    let cliCalled = false;
    const wrapped = withDirectGhFetch<Run, Opts>(async () => {
      cliCalled = true;
      return { code: 0, stdout: "cli", stderr: "", timedOut: false };
    }, fetch);
    const started = performance.now();
    try {
      const result = await wrapped(["api", "repos/{owner}/{repo}/pulls/1"], {
        env: {
          JIG_GITHUB_TRANSPORT: "fetch",
          JIG_GITHUB_API_URL: "http://127.0.0.1:4444",
          PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        },
        cwd: root,
        timeoutSec: 0.2,
      });
      // The slow fresh read is cancelled at the call's one-second floor, and
      // the fallback starts nothing with the spent budget.
      expect(result.timedOut).toBe(true);
      expect(result.code).toBe(124);
      expect(cliCalled).toBe(false);
      expect(performance.now() - started).toBeLessThan(1_500);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reaches the CLI without a Git probe when the direct path cannot serve the call", async () => {
    const root = mkdtempSync(join(tmpdir(), "gh-direct-ineligible-"));
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    // A call the parser refuses (a mutation) must not wait on this probe.
    writeFakeProgram(join(bin, "git"), "#!/usr/bin/env bash\nsleep 5\n");
    let cliCalled = false;
    const wrapped = withDirectGhFetch<Run, Opts>(async () => {
      cliCalled = true;
      return { code: 0, stdout: "cli", stderr: "", timedOut: false };
    }, fetch);
    const started = performance.now();
    try {
      const result = await wrapped(
        ["api", "--method", "POST", "user/repos", "-f", "name=widgets"],
        {
          env: {
            JIG_GITHUB_TRANSPORT: "fetch",
            JIG_GITHUB_API_URL: "http://127.0.0.1:4444",
            PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
          },
          cwd: root,
          timeoutSec: 10,
        },
      );
      expect(result.stdout).toBe("cli");
      expect(cliCalled).toBe(true);
      // No origin read ran: the slow Git would have held this for two seconds.
      expect(performance.now() - started).toBeLessThan(1_000);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("stops waiting on a shared token probe when this caller's signal aborts", async () => {
    let releaseAuth!: () => void;
    const authGate = new Promise<void>((resolve) => {
      releaseAuth = resolve;
    });
    const authStarted = Promise.withResolvers<void>();
    const cliCalls: string[][] = [];
    const wrapped = withDirectGhFetch<Run, Opts>(
      async (argv) => {
        if (argv[0] === "auth" && argv[1] === "token") {
          authStarted.resolve();
          await authGate;
          return {
            code: 0,
            stdout: "shared-token\n",
            stderr: "",
            timedOut: false,
          };
        }
        cliCalls.push(argv);
        return { code: 0, stdout: "cli-fallback", stderr: "", timedOut: false };
      },
      (async () => Response.json({ ok: true })) as unknown as typeof fetch,
    );
    const configDir = mkdtempSync(join(tmpdir(), "gh-direct-abort-wait-"));
    const env = {
      GH_CONFIG_DIR: configDir,
      JIG_GITHUB_TRANSPORT: "fetch",
      JIG_GITHUB_API_URL: "http://127.0.0.1:4444",
    };
    const first = wrapped(["api", "repos/acme/widgets/pulls/1"], {
      env,
      timeoutSec: 5,
    });
    let second: Promise<Run> | undefined;
    try {
      await authStarted.promise;
      const controller = new AbortController();
      second = wrapped(["api", "repos/acme/widgets/pulls/2"], {
        env,
        timeoutSec: 5,
        signal: controller.signal,
      });
      await Bun.sleep(20);
      const started = performance.now();
      controller.abort();
      const settled = await Promise.race([
        second,
        Bun.sleep(400).then(() => null),
      ]);
      expect(performance.now() - started).toBeLessThan(400);
      expect(settled).not.toBeNull();
      expect(settled?.code).toBe(1);
      expect(settled?.timedOut).toBe(false);
      expect(cliCalls).toHaveLength(0);
    } finally {
      releaseAuth();
      await first;
      await second;
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  it("starts no HTTP request once the absolute deadline passed during the token probe", async () => {
    const fetchCalls: string[] = [];
    const wrapped = withDirectGhFetch<Run, Opts>(
      async (argv) => {
        if (argv[0] === "auth" && argv[1] === "token") {
          await Bun.sleep(80);
          return {
            code: 0,
            stdout: "late-token\n",
            stderr: "",
            timedOut: false,
          };
        }
        return { code: 0, stdout: "cli-fallback", stderr: "", timedOut: false };
      },
      (async (input: string | URL | Request) => {
        fetchCalls.push(String(input));
        return Response.json({ ok: true });
      }) as unknown as typeof fetch,
    );
    const configDir = mkdtempSync(join(tmpdir(), "gh-direct-deadline-"));
    try {
      const result = await wrapped(["api", "repos/acme/widgets/pulls/3"], {
        env: {
          GH_CONFIG_DIR: configDir,
          JIG_GITHUB_TRANSPORT: "fetch",
          JIG_GITHUB_API_URL: "http://127.0.0.1:4444",
        },
        timeoutSec: 0.02,
        deadlineAt: Temporal.Now.instant().epochMilliseconds + 20,
      });
      expect(fetchCalls).toHaveLength(0);
      expect(result.code).toBe(1);
      expect(result.timedOut).toBe(false);
    } finally {
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  it("keeps a shared token probe alive when its initiating caller aborts while another caller waits", async () => {
    let releaseAuth!: () => void;
    const authGate = new Promise<void>((resolve) => {
      releaseAuth = resolve;
    });
    const authStarted = Promise.withResolvers<void>();
    let authCalls = 0;
    let authSignal: AbortSignal | undefined;
    let authTimeoutSec: number | undefined;
    const cliCalls: string[][] = [];
    const fetchAuthHeaders: Array<string | null> = [];
    const wrapped = withDirectGhFetch<Run, Opts>(
      async (argv, opts) => {
        if (argv[0] === "auth" && argv[1] === "token") {
          authCalls += 1;
          authSignal = opts.signal;
          authTimeoutSec = opts.timeoutSec;
          authStarted.resolve();
          // Mirror proc.ts: an inherited AbortSignal stops the child process.
          const aborted = new Promise<boolean>((resolve) => {
            if (opts.signal?.aborted) {
              resolve(true);
              return;
            }
            opts.signal?.addEventListener("abort", () => resolve(true), {
              once: true,
            });
          });
          const cancelled = await Promise.race([
            authGate.then(() => false),
            aborted,
          ]);
          if (cancelled) {
            return {
              code: 1,
              stdout: "",
              stderr: "aborted\n",
              timedOut: false,
            };
          }
          return {
            code: 0,
            stdout: "shared-token\n",
            stderr: "",
            timedOut: false,
          };
        }
        cliCalls.push(argv);
        return { code: 0, stdout: "cli-fallback", stderr: "", timedOut: false };
      },
      (async (_input: string | URL | Request, init?: RequestInit) => {
        fetchAuthHeaders.push(new Headers(init?.headers).get("authorization"));
        return Response.json({ ok: true });
      }) as unknown as typeof fetch,
    );
    const configDir = mkdtempSync(join(tmpdir(), "gh-direct-abort-initiator-"));
    const env = {
      GH_CONFIG_DIR: configDir,
      JIG_GITHUB_TRANSPORT: "fetch",
      JIG_GITHUB_API_URL: "http://127.0.0.1:4444",
    };
    const firstController = new AbortController();
    const first = wrapped(["api", "repos/acme/widgets/pulls/1"], {
      env,
      timeoutSec: 1,
      signal: firstController.signal,
    });
    let second: Promise<Run> | undefined;
    try {
      await authStarted.promise;
      second = wrapped(["api", "repos/acme/widgets/pulls/2"], {
        env,
        timeoutSec: 5,
      });
      await Bun.sleep(20);
      const started = performance.now();
      firstController.abort();
      const settledFirst = await Promise.race([
        first,
        Bun.sleep(400).then(() => null),
      ]);
      expect(performance.now() - started).toBeLessThan(400);
      expect(settledFirst).not.toBeNull();
      expect(settledFirst?.code).toBe(1);
      expect(settledFirst?.timedOut).toBe(false);
      expect(authSignal).toBeUndefined();
      expect(authTimeoutSec).toBe(10);

      releaseAuth();
      const settledSecond = await second;
      expect(settledSecond.code).toBe(0);
      expect(cliCalls).toHaveLength(0);

      // The shared probe succeeded and cached the valid token rather than a
      // 60-second negative entry.
      const third = await wrapped(["api", "repos/acme/widgets/pulls/3"], {
        env,
        timeoutSec: 5,
      });
      expect(third.code).toBe(0);
      expect(authCalls).toBe(1);
      expect(cliCalls).toHaveLength(0);
      expect(fetchAuthHeaders).toEqual([
        "Bearer shared-token",
        "Bearer shared-token",
      ]);
    } finally {
      releaseAuth();
      await first;
      await second;
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  it("reaches the CLI without a Git probe when a placeholder call is otherwise ineligible", async () => {
    const root = mkdtempSync(
      join(tmpdir(), "gh-direct-placeholder-ineligible-"),
    );
    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    writeFakeProgram(join(bin, "git"), "#!/usr/bin/env bash\nsleep 5\n");
    const cliCalls: string[][] = [];
    const wrapped = withDirectGhFetch<Run, Opts>(async (argv) => {
      cliCalls.push(argv);
      return { code: 0, stdout: "cli", stderr: "", timedOut: false };
    }, fetch);
    const env = {
      JIG_GITHUB_TRANSPORT: "fetch",
      JIG_GITHUB_API_URL: "http://127.0.0.1:4444",
      PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
    };
    try {
      for (const argv of [
        [
          "api",
          "-X",
          "POST",
          "repos/{owner}/{repo}/issues/1/comments",
          "-f",
          "body=hi",
        ],
        ["api", "repos/{owner}/{repo}/pulls/7", "--jq", ".state"],
      ]) {
        const started = performance.now();
        const result = await wrapped(argv, {
          env,
          cwd: root,
          timeoutSec: 10,
        });
        expect(result.stdout).toBe("cli");
        // A slow Git probe would have held either call for two seconds.
        expect(performance.now() - started).toBeLessThan(1_000);
      }
      expect(cliCalls).toHaveLength(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("detects test mode, explicit transport flags, and fake gh binaries cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "..gh-direct-detect-"));
    try {
      const binDir = join(dir, "bin");
      mkdirSync(binDir, { recursive: true });
      writeFakeProgram(join(binDir, "gh"), "#!/usr/bin/env bash\nexit 0\n");

      expect(directFetchEnabled({ NODE_ENV: "test" })).toBe(false);
      expect(
        directFetchEnabled({ NODE_ENV: "test", JIG_GITHUB_TRANSPORT: "fetch" }),
      ).toBe(true);
      expect(
        directFetchEnabled({
          NODE_ENV: "production",
          JIG_GITHUB_TRANSPORT: "gh",
        }),
      ).toBe(false);
      expect(
        directFetchEnabled({
          NODE_ENV: "production",
          PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
        }),
      ).toBe(false);

      // GHES and *.ghe.com base URLs resolve properly.
      const ghe = parseDirectApiCall(
        ["api", "repos/o/r/pulls/1"],
        { GH_HOST: "acme.ghe.com" },
        {},
      );
      expect(ghe).toMatchObject({
        kind: "rest",
        url: "https://api.acme.ghe.com/repos/o/r/pulls/1",
      });
      const ghes = parseDirectApiCall(
        ["api", "repos/o/r/pulls/1"],
        { GH_HOST: "git.internal.example" },
        {},
      );
      expect(ghes).toMatchObject({
        kind: "rest",
        url: "https://git.internal.example/api/v3/repos/o/r/pulls/1",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
