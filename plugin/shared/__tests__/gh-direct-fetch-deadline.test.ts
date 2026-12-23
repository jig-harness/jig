import { afterEach, expect, it, setSystemTime } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resetDirectFetchAuthCache,
  withDirectGhFetch,
} from "../outbound/gh-direct-fetch.ts";
import type { GhRun } from "../outbound/github.ts";
import { currentMs } from "../time.ts";

afterEach(() => {
  resetDirectFetchAuthCache();
  setSystemTime();
});

type Run = GhRun & { stdout: string };

interface Opts {
  env?: Record<string, string | undefined>;
  timeoutSec?: number;
  deadlineAt?: number;
  onSpawn?: () => void;
}

it.each(["token lookup", "request setup"])(
  "starts no HTTP request when the deadline passes during %s",
  async (stage) => {
    setSystemTime(1_000_000);
    const deadlineAt = currentMs() + 30_000;
    const probeStarted = Promise.withResolvers<void>();
    const answerToken = Promise.withResolvers<void>();
    let setups = 0;
    const fetchCalls: string[] = [];
    const fallbackCalls: string[][] = [];
    const wrapped = withDirectGhFetch<Run, Opts>(
      async (argv) => {
        if (argv[0] === "auth" && argv[1] === "token") {
          probeStarted.resolve();
          await answerToken.promise;
          return {
            code: 0,
            stdout: "late-token\n",
            stderr: "",
            timedOut: false,
          };
        }
        fallbackCalls.push(argv);
        return { code: 0, stdout: "cli-fallback", stderr: "", timedOut: false };
      },
      (async (input: string | URL | Request) => {
        fetchCalls.push(String(input));
        return Response.json({ ok: true });
      }) as unknown as typeof fetch,
    );
    const configDir = mkdtempSync(join(tmpdir(), "gh-direct-deadline-"));
    try {
      const pending = wrapped(["api", "repos/example/widgets/pulls/3"], {
        env: {
          GH_CONFIG_DIR: configDir,
          JIG_GITHUB_TRANSPORT: "fetch",
          JIG_GITHUB_API_URL: "http://127.0.0.1:4444",
        },
        deadlineAt,
        onSpawn: () => {
          setups++;
          if (stage === "request setup") setSystemTime(deadlineAt);
        },
      });
      // Let the waiting call receive a valid token even when its clock has
      // advanced. Real timers do not move with setSystemTime.
      await Promise.race([probeStarted.promise, pending]);
      if (stage === "token lookup") setSystemTime(deadlineAt);
      answerToken.resolve();
      const result = await pending;
      expect(setups).toBe(stage === "request setup" ? 1 : 0);
      expect(fallbackCalls).toHaveLength(0);
      expect(fetchCalls).toHaveLength(0);
      expect(result).toMatchObject({
        code: 1,
        timedOut: false,
        held: {
          code: "too-costly",
          reason: expect.stringContaining("before sending the HTTP request"),
        },
      });
    } finally {
      rmSync(configDir, { recursive: true, force: true });
    }
  },
);
