/**
 * A GitHub GraphQL request sent over HTTPS (`JIG_GITHUB_GRAPHQL_URL`) keeps to
 * the same budget record as a run of `gh` signed in with the same token: it
 * is admitted against it, and what its answer says is recorded there.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expectSpawnExited } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import {
  budgetGovernor,
  budgetPath,
  credentialKey,
  sqliteBudgetStore,
} from "../../../../plugin/shared/outbound/budget.ts";
import {
  githubCredential,
  setForgeGovernor,
} from "../../../../plugin/shared/outbound/github-budget.ts";
import { installationOwner } from "../../../../plugin/shared/outbound/github-credential.ts";
import { claimForgeSlot } from "../../../../plugin/shared/outbound/forge-pacing.ts";
import {
  heldSystems,
  holdUnanswered,
  stopHolding,
} from "../../../../plugin/shared/outbound/hold.ts";
import {
  ledgerReport,
  setDefaultLedgerPath,
} from "../../../../plugin/shared/outbound/ledger.ts";
import { closeDatabase } from "../../../../plugin/shared/records/db.ts";
import { currentMs } from "../../../../plugin/shared/time.ts";
import {
  GitHubApiError,
  httpTransport,
} from "../../../../packages/harness/src/shared/tracker/github/transport.ts";
import { GitHubClient } from "../../../../packages/harness/src/skills/reflect/lib/github/api.ts";

const TOKEN = "https-budget-token";
const ENV = { GH_TOKEN: TOKEN };
const PROCESS_FIXTURE = join(
  import.meta.dir,
  "fixtures",
  "github-https-budget-process.ts",
);

const cleanups: (() => void)[] = [];
afterEach(() => {
  setForgeGovernor(null);
  for (const cleanup of cleanups.splice(0)) cleanup();
});

/** The machine's one budget database, which each test case opens a store over. */
function databasePath(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-https-budget-"));
  const path = join(dir, "budget.sqlite");
  cleanups.push(() => {
    closeDatabase(path);
    rmSync(dir, { recursive: true, force: true });
  });
  return path;
}

/** A stub GitHub GraphQL endpoint answering every request with `answer`, counting them. */
function stubServer(answer: () => Response): {
  url: string;
  hits: () => number;
} {
  let hits = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => {
      hits += 1;
      return answer();
    },
  });
  cleanups.push(() => server.stop(true));
  return { url: `http://127.0.0.1:${server.port}/graphql`, hits: () => hits };
}

/** An isolated home directory and fake `gh` program on PATH for separate child processes. */
function isolatedMachine(mode: "ok" | "refuse-pulls"): {
  home: string;
  binDir: string;
  logFile: string;
  calls: () => string[][];
} {
  const root = mkdtempSync(join(tmpdir(), "jig-https-budget-proc-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const binDir = join(root, "bin");
  const logFile = join(root, "gh-calls.jsonl");
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const script = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
const logFile = process.env.JIG_FAKE_GH_LOG;
if (logFile) appendFileSync(logFile, JSON.stringify(args) + "\\n");
if (args[0] === "api" && args[1] === "user") {
  const reset = Math.floor(Date.now() / 1000) + 1800;
  const body = JSON.stringify({ id: 42, login: "octocat" });
  if (args.includes("--include")) {
    process.stdout.write(
      \`HTTP/2.0 200 OK\\r\\nX-Ratelimit-Resource: core\\r\\nX-Ratelimit-Limit: 5000\\r\\nX-Ratelimit-Remaining: 4999\\r\\nX-Ratelimit-Reset: \${reset}\\r\\n\\r\\n\${body}\`,
    );
  } else {
    process.stdout.write(body);
  }
  process.exit(0);
}
if (${JSON.stringify(mode)} === "refuse-pulls" && args[0] === "api" && args[1] === "repos/o/r/pulls") {
  const body = JSON.stringify({ message: "You have exceeded a secondary rate limit" });
  process.stdout.write(
    args.includes("--include")
      ? \`HTTP/2.0 403 Forbidden\\nRetry-After: 120\\n\\n\${body}\`
      : body,
  );
  process.stderr.write("gh: You have exceeded a secondary rate limit (HTTP 403)\\n");
  process.exit(1);
}
process.stdout.write("{}");
process.exit(0);
`;
  writeFakeProgram(join(binDir, "gh"), script);
  return {
    home,
    binDir,
    logFile,
    calls: () =>
      existsSync(logFile)
        ? readFileSync(logFile, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as string[])
        : [],
  };
}

interface HttpsProcessResult {
  ok: boolean;
  data?: unknown;
  isGitHubApiError?: boolean;
  code?: string | null;
  until?: number | null;
  sent?: boolean | null;
  message?: string;
}

interface GhProcessResult {
  code: number;
  stdout: string;
  stderr: string;
  failure: { code: string; until: number | null; reason: string } | null;
}

async function runChild<T>(
  machine: { home: string; binDir: string; logFile: string },
  extraEnv: Record<string, string>,
): Promise<T> {
  const child = Bun.spawn([process.execPath, PROCESS_FIXTURE], {
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      HOME: machine.home,
      USERPROFILE: machine.home,
      PATH: `${machine.binDir}${delimiter}${process.env.PATH ?? ""}`,
      GH_TOKEN: TOKEN,
      JIG_FORGE_BUDGET: "on",
      JIG_GITHUB_TRANSPORT: "gh",
      JIG_FAKE_GH_LOG: machine.logFile,
      ...extraEnv,
    },
  });
  try {
    await expectSpawnExited(child, 0, extraEnv.JIG_TEST_MODE);
    return JSON.parse((await new Response(child.stdout).text()).trim()) as T;
  } finally {
    child.kill();
    await child.exited;
  }
}

/** Hold `token`'s own record in the machine's budget database, as a release that knew no owners did. */
function holdTokenRecord(home: string, token: string, until: number): void {
  const path = budgetPath(home);
  sqliteBudgetStore(path).update(credentialKey("github", token), () => ({
    requests: { limit: null, remaining: null, resetAt: null },
    complexity: { limit: null, remaining: null, resetAt: null },
    limitedUntil: until,
    why: "secondary limit",
    observedAt: currentMs(),
  }));
  closeDatabase(path);
}

const QUERY = "query Viewer { viewer { login } }";

describe("a GitHub request over HTTPS in the shared budget record", () => {
  it("holds a gh call in another process after the refusal it met, until its retry-after passes", async () => {
    const machine = isolatedMachine("ok");
    const server = stubServer(
      () =>
        new Response(
          JSON.stringify({
            message: "You have exceeded a secondary rate limit.",
          }),
          {
            status: 403,
            headers: {
              "content-type": "application/json",
              "retry-after": "120",
            },
          },
        ),
    );
    const refused = await runChild<HttpsProcessResult>(machine, {
      JIG_TEST_MODE: "https",
      JIG_TEST_URL: server.url,
    });
    expect(refused.ok).toBe(false);
    expect(refused.isGitHubApiError).toBe(true);
    expect(refused.code).toBe("rate-limited");
    expect(refused.until).toBeGreaterThan(currentMs() + 100_000);
    expect(server.hits()).toBe(1);

    const held = await runChild<GhProcessResult>(machine, {
      JIG_TEST_MODE: "gh",
      JIG_TEST_GH_ARGS: JSON.stringify(["pr", "view", "1", "--json", "title"]),
    });
    expect(held.code).toBe(1);
    expect(held.failure?.code).toBe("rate-limited");
    expect(held.failure?.until).toBeGreaterThan(currentMs() + 100_000);
    expect(held.failure?.until).toBeLessThanOrEqual(currentMs() + 121_000);
    expect(machine.calls().filter((argv) => argv[0] === "pr")).toHaveLength(0);

    // Once the owner is cached, a second gh child makes no gh invocation at all while held.
    const countBeforeSecond = machine.calls().length;
    const stillHeld = await runChild<GhProcessResult>(machine, {
      JIG_TEST_MODE: "gh",
      JIG_TEST_GH_ARGS: JSON.stringify(["pr", "view", "1", "--json", "title"]),
    });
    expect(stillHeld.failure?.code).toBe("rate-limited");
    expect(machine.calls()).toHaveLength(countBeforeSecond);

    const after = await runChild<GhProcessResult>(machine, {
      JIG_TEST_MODE: "gh",
      JIG_TEST_GH_ARGS: JSON.stringify(["pr", "view", "1", "--json", "title"]),
      JIG_TEST_CLOCK_OFFSET_MS: "125000",
    });
    expect(after.code).toBe(0);
    expect(machine.calls().filter((argv) => argv[0] === "pr")).toEqual([
      ["pr", "view", "1", "--json", "title"],
    ]);
  });

  it("sends nothing while a gh call's refusal holds the token, answering with the wait the record names", async () => {
    const machine = isolatedMachine("refuse-pulls");
    const server = stubServer(() =>
      Response.json({ data: { viewer: { login: "x" } } }),
    );
    const ghRefusal = await runChild<GhProcessResult>(machine, {
      JIG_TEST_MODE: "gh",
      JIG_TEST_GH_ARGS: JSON.stringify(["api", "repos/o/r/pulls"]),
    });
    expect(ghRefusal.code).toBe(1);
    expect(ghRefusal.stdout).not.toStartWith("HTTP/");
    expect(ghRefusal.failure?.code).toBe("rate-limited");
    const until = ghRefusal.failure?.until ?? 0;
    expect(until).toBeGreaterThan(currentMs() + 100_000);
    expect(until).toBeLessThanOrEqual(currentMs() + 121_000);
    expect(machine.calls()).toContainEqual([
      "api",
      "repos/o/r/pulls",
      "--include",
    ]);

    const held = await runChild<HttpsProcessResult>(machine, {
      JIG_TEST_MODE: "https",
      JIG_TEST_URL: server.url,
    });
    expect(held.ok).toBe(false);
    expect(held.isGitHubApiError).toBe(true);
    expect(held.code).toBe("rate-limited");
    expect(held.until).toBe(until);
    expect(server.hits()).toBe(0);

    const resumed = await runChild<HttpsProcessResult>(machine, {
      JIG_TEST_MODE: "https",
      JIG_TEST_URL: server.url,
      JIG_TEST_CLOCK_OFFSET_MS: "125000",
    });
    expect(resumed.ok).toBe(true);
    expect(resumed.data).toEqual({ viewer: { login: "x" } });
    expect(server.hits()).toBe(1);
  });

  it("sends nothing while an installation token's own record keeps a hold its owner's does not have yet", async () => {
    const machine = isolatedMachine("ok");
    const server = stubServer(() =>
      Response.json({ data: { viewer: { login: "x" } } }),
    );
    const token = "ghs_https-budget-installation";
    const until = currentMs() + 600_000;
    holdTokenRecord(machine.home, token, until);
    const held = await runChild<HttpsProcessResult>(machine, {
      JIG_TEST_MODE: "https",
      JIG_TEST_URL: server.url,
      GH_TOKEN: token,
      JIG_GITHUB_INSTALLATION_ID: "77",
    });
    expect(held.code).toBe("rate-limited");
    expect(held.until).toBe(until);
    expect(held.sent).toBe(false);
    expect(server.hits()).toBe(0);
    expect(machine.calls()).toEqual([]);
    expect(
      ledgerReport({ path: budgetPath(machine.home) }).rows,
    ).toContainEqual(
      expect.objectContaining({
        credential: credentialKey("github", token),
        owner: installationOwner("github.com", 77),
        window: "complexity",
        requests: 0,
      }),
    );
  });

  it("records the GraphQL balance an answer's headers report, reserving a point before it is sent", async () => {
    const path = databasePath();
    const reset = Math.floor(currentMs() / 1000) + 1800;
    const server = stubServer(() =>
      Response.json(
        { data: { viewer: { login: "x" } } },
        {
          headers: {
            "x-ratelimit-resource": "graphql",
            "x-ratelimit-limit": "5000",
            "x-ratelimit-remaining": "4321",
            "x-ratelimit-reset": String(reset),
          },
        },
      ),
    );
    setForgeGovernor(
      budgetGovernor(sqliteBudgetStore(path), { share: () => null }),
    );
    const transport = httpTransport(server.url, TOKEN);
    expect(await transport(QUERY, {}, undefined, true)).toEqual({
      viewer: { login: "x" },
    });
    const record = sqliteBudgetStore(path).read(githubCredential(ENV));
    expect(record?.complexity).toMatchObject({
      limit: 5000,
      remaining: 4321,
      resetAt: reset * 1000,
    });
    // The next request reserves a point of the balance before it leaves.
    await transport(QUERY, {}, undefined, true);
    expect(server.hits()).toBe(2);
    expect(
      sqliteBudgetStore(path).read(githubCredential(ENV))?.complexity.remaining,
    ).toBe(4320);
  });

  it("tells a reflection-store write the record refused that nothing was sent", async () => {
    const path = databasePath();
    const server = stubServer(() => Response.json({ data: {} }));
    setForgeGovernor(
      budgetGovernor(sqliteBudgetStore(path), { share: () => null }),
    );
    sqliteBudgetStore(path).update(githubCredential(ENV), () => ({
      requests: { limit: null, remaining: null, resetAt: null },
      complexity: { limit: 5000, remaining: 0, resetAt: currentMs() + 600_000 },
      limitedUntil: null,
      why: null,
      observedAt: currentMs(),
    }));
    const client = new GitHubClient({
      transport: httpTransport(server.url, TOKEN),
      intervalMs: 0,
    });
    const refused = await client
      .write("mutation Add { addComment { clientMutationId } }", {})
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(refused).toBeInstanceOf(GitHubApiError);
    expect((refused as GitHubApiError).code).toBe("rate-limited");
    expect((refused as GitHubApiError).sent).toBe(false);
    expect((refused as GitHubApiError).message).not.toContain(
      "may have been applied",
    );
    expect(server.hits()).toBe(0);
  });

  it("holds the credential on a refusal whose body could not be read, from the headers it did send", async () => {
    const path = databasePath();
    setForgeGovernor(
      budgetGovernor(sqliteBudgetStore(path), { share: () => null }),
    );
    let sends = 0;
    const lostBody = (async () => {
      sends += 1;
      const res = new Response("", {
        status: 429,
        headers: { "retry-after": "120" },
      });
      Object.defineProperty(res, "text", {
        value: () => Promise.reject(new Error("socket closed")),
      });
      return res;
    }) as unknown as typeof fetch;
    const refused = await httpTransport(
      "https://github.example/graphql",
      TOKEN,
      lostBody,
    )(QUERY, {}, undefined, false).then(
      () => null,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(GitHubApiError);
    expect((refused as GitHubApiError).code).toBe("rate-limited");
    expect(sends).toBe(1);
    const record = sqliteBudgetStore(path).read(githubCredential(ENV));
    expect(record?.limitedUntil ?? 0).toBeGreaterThan(currentMs() + 100_000);
  });

  it("holds the credential on a refusal whose body stalls until the call is cancelled", async () => {
    const path = databasePath();
    setForgeGovernor(
      budgetGovernor(sqliteBudgetStore(path), { share: () => null }),
    );
    const controller = new AbortController();
    const stalled = (async () => {
      const res = new Response("", {
        status: 429,
        headers: { "retry-after": "120" },
      });
      Object.defineProperty(res, "text", {
        value: () =>
          new Promise((_, reject) => {
            controller.signal.addEventListener("abort", () =>
              reject(controller.signal.reason),
            );
            queueMicrotask(() => controller.abort(new Error("stop")));
          }),
      });
      return res;
    }) as unknown as typeof fetch;
    const refused = await httpTransport(
      "https://github.example/graphql",
      TOKEN,
      stalled,
    )(QUERY, {}, controller.signal, false).then(
      () => null,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(GitHubApiError);
    expect((refused as GitHubApiError).sent).toBe(true);
    expect((refused as GitHubApiError).code).toBe("rate-limited");
    const record = sqliteBudgetStore(path).read(githubCredential(ENV));
    expect(record?.limitedUntil ?? 0).toBeGreaterThan(currentMs() + 100_000);
  });

  it("keeps a GraphQL refusal in a received success response when the call is cancelled", async () => {
    const controller = new AbortController();
    const answered = (async () => {
      const res = new Response(
        JSON.stringify({ errors: [{ type: "RATE_LIMITED", message: "slow" }] }),
        { status: 200 },
      );
      queueMicrotask(() => controller.abort(new Error("stop")));
      return res;
    }) as unknown as typeof fetch;
    const refused = await httpTransport(
      "https://github.example/graphql",
      TOKEN,
      answered,
    )(QUERY, {}, controller.signal, false).then(
      () => null,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(GitHubApiError);
    expect((refused as GitHubApiError).code).toBe("rate-limited");
    expect((refused as GitHubApiError).sent).toBe(true);
  });

  it("keeps a cancellation after the request went out marked as sent, and one before it unsent", async () => {
    const path = databasePath();
    setForgeGovernor(
      budgetGovernor(sqliteBudgetStore(path), { share: () => null }),
    );
    const controller = new AbortController();
    const cut = (async (_url: unknown, init?: RequestInit) => {
      controller.abort(new Error("stop"));
      init?.signal?.throwIfAborted();
      return Response.json({ data: {} });
    }) as unknown as typeof fetch;
    const after = await httpTransport(
      "https://github.example/graphql",
      TOKEN,
      cut,
    )(QUERY, {}, controller.signal, false).then(
      () => null,
      (error: unknown) => error,
    );
    expect(after).toBeInstanceOf(GitHubApiError);
    expect((after as GitHubApiError).sent).toBe(true);

    const before = new AbortController();
    before.abort(new Error("never started"));
    const untouched = await httpTransport(
      "https://github.example/graphql",
      TOKEN,
      (() => {
        throw new Error("must not be sent");
      }) as unknown as typeof fetch,
    )(QUERY, {}, before.signal, false).then(
      () => null,
      (error: unknown) => error,
    );
    expect((untouched as GitHubApiError).sent).toBe(false);
  });
  it("holds no system and sends nothing when a request is cancelled while waiting for its pacing slot", async () => {
    const path = databasePath();
    setDefaultLedgerPath(path);
    holdUnanswered(`${path}.hold`);
    cleanups.push(() => {
      stopHolding();
      setDefaultLedgerPath(null);
    });
    const env = { ...ENV, JIG_FORGE_BUDGET: "on" };
    setForgeGovernor(
      budgetGovernor(sqliteBudgetStore(path), { share: () => null }),
    );
    // Another process took the credential's slot, so the request must wait.
    const owner = githubCredential(env);
    const claimed = claimForgeSlot(owner, currentMs(), path);
    expect(claimed.ok && claimed.value).toBe(0);
    let fetched = 0;
    const counting = (async () => {
      fetched += 1;
      return Response.json({ data: {} });
    }) as unknown as typeof fetch;
    const controller = new AbortController();
    const pending = httpTransport(
      "https://github.example/graphql",
      TOKEN,
      counting,
      env,
    )(QUERY, {}, controller.signal, false).then(
      () => null,
      (error: unknown) => error,
    );
    controller.abort(new Error("stop"));
    const refused = await pending;
    expect(refused).toBeInstanceOf(GitHubApiError);
    expect((refused as GitHubApiError).sent).toBe(false);
    expect(fetched).toBe(0);
    expect(heldSystems().size).toBe(0);

    const next = await httpTransport(
      "https://github.example/graphql",
      TOKEN,
      counting,
      env,
    )(QUERY, {}, undefined, false);
    expect(next).toBeDefined();
    expect(fetched).toBe(1);
  });
});
