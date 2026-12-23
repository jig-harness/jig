import { afterEach, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resetDirectFetchAuthCache,
  withDirectGhFetch,
} from "../outbound/gh-direct-fetch.ts";
import type { GhRun } from "../outbound/github.ts";

afterEach(() => {
  resetDirectFetchAuthCache();
});

type Run = GhRun & { stdout: string };

interface Opts {
  env?: Record<string, string | undefined>;
  timeoutSec?: number;
  deadlineAt?: number;
}

it("starts no HTTP request once the absolute deadline passed during the token probe", async () => {
  const fetchCalls: string[] = [];
  const wrapped = withDirectGhFetch<Run, Opts>(
    async (argv) => {
      if (argv[0] === "auth" && argv[1] === "token") {
        await Bun.sleep(80);
        return { code: 0, stdout: "late-token\n", stderr: "", timedOut: false };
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
