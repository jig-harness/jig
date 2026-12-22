/**
 * Cross-process budget sharing between the HTTPS fetch transport
 * (`githubFetchTransport`) and the `gh` CLI wrapper (`ghCall`): each side runs
 * in its own child process against an isolated SQLite budget database under
 * `HOME`, without replacing the module-global governor.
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
import { expectSpawnExited } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import { currentMs } from "../time.ts";

const TOKEN = "cross-process-forge-token";
const FIXTURE = join(
  import.meta.dir,
  "fixtures",
  "github-cross-process-budget.ts",
);

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

interface IsolatedMachine {
  home: string;
  binDir: string;
  logFile: string;
  calls: () => string[][];
}

function isolatedMachine(mode: "ok" | "refuse-pulls"): IsolatedMachine {
  const root = mkdtempSync(join(tmpdir(), "jig-gh-fetch-cross-proc-"));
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
  process.stdout.write(
    args.includes("--include")
      ? \`HTTP/2.0 200 OK\\r\\nX-Ratelimit-Resource: core\\r\\nX-Ratelimit-Limit: 5000\\r\\nX-Ratelimit-Remaining: 4999\\r\\nX-Ratelimit-Reset: \${reset}\\r\\n\\r\\n\${body}\`
      : body,
  );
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

interface FetchResult {
  ok: boolean;
  fetches: number;
  failure: { code: string; until: number | null; reason: string } | null;
}

interface GhResult {
  code: number;
  stdout: string;
  stderr: string;
  failure: { code: string; until: number | null; reason: string } | null;
}

async function runChild<T>(
  machine: IsolatedMachine,
  extraEnv: Record<string, string>,
): Promise<T> {
  const child = Bun.spawn([process.execPath, FIXTURE], {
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

describe("cross-process GitHub budget between HTTPS fetch and gh", () => {
  it("holds a gh child process after an HTTPS fetch secondary-limit refusal until retry-after passes", async () => {
    const machine = isolatedMachine("ok");
    const refused = await runChild<FetchResult>(machine, {
      JIG_TEST_MODE: "fetch-graphql",
      JIG_TEST_FETCH_REPLY: "refuse",
    });
    expect(refused.ok).toBe(false);
    expect(refused.fetches).toBe(1);
    expect(refused.failure?.code).toBe("rate-limited");
    expect(refused.failure?.until).toBeGreaterThan(currentMs() + 100_000);

    const held = await runChild<GhResult>(machine, {
      JIG_TEST_MODE: "gh",
      JIG_TEST_GH_ARGS: JSON.stringify(["pr", "view", "1", "--json", "title"]),
    });
    expect(held.code).toBe(1);
    expect(held.failure?.code).toBe("rate-limited");
    expect(held.failure?.until).toBeGreaterThan(currentMs() + 100_000);
    expect(held.failure?.until).toBeLessThanOrEqual(currentMs() + 121_000);
    expect(machine.calls().filter((argv) => argv[0] === "pr")).toHaveLength(0);

    const after = await runChild<GhResult>(machine, {
      JIG_TEST_MODE: "gh",
      JIG_TEST_GH_ARGS: JSON.stringify(["pr", "view", "1", "--json", "title"]),
      JIG_TEST_CLOCK_OFFSET_MS: "125000",
    });
    expect(after.code).toBe(0);
    expect(machine.calls().filter((argv) => argv[0] === "pr")).toEqual([
      ["pr", "view", "1", "--json", "title"],
    ]);
  });

  it("holds HTTPS fetch child processes after a real refusal through the gh wrapper until retry-after passes", async () => {
    const machine = isolatedMachine("refuse-pulls");
    const ghRefusal = await runChild<GhResult>(machine, {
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

    const heldGraphql = await runChild<FetchResult>(machine, {
      JIG_TEST_MODE: "fetch-graphql",
      JIG_TEST_FETCH_REPLY: "ok",
    });
    expect(heldGraphql.ok).toBe(false);
    expect(heldGraphql.fetches).toBe(0);
    expect(heldGraphql.failure?.code).toBe("rate-limited");
    expect(heldGraphql.failure?.until).toBe(until);

    const heldRest = await runChild<FetchResult>(machine, {
      JIG_TEST_MODE: "fetch-rest",
      JIG_TEST_FETCH_REPLY: "ok",
    });
    expect(heldRest.ok).toBe(false);
    expect(heldRest.fetches).toBe(0);
    expect(heldRest.failure?.code).toBe("rate-limited");
    expect(heldRest.failure?.until).toBe(until);

    const resumed = await runChild<FetchResult>(machine, {
      JIG_TEST_MODE: "fetch-graphql",
      JIG_TEST_FETCH_REPLY: "ok",
      JIG_TEST_CLOCK_OFFSET_MS: "125000",
    });
    expect(resumed.ok).toBe(true);
    expect(resumed.fetches).toBe(1);
  });
});
