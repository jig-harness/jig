/**
 * One child process of the cross-process `githubFetchTransport` / `ghCall`
 * shared-budget test: uses the machine's real SQLite store under `HOME`
 * (no `setForgeGovernor`), runs either `githubFetchTransport` (`fetch-graphql`,
 * `fetch-rest`) or `ghCall` (`gh`), and prints the outcome as one JSON line.
 */
import {
  credentialKey,
  defaultGovernor,
} from "../../outbound/budget.ts";
import { ghRunFailure } from "../../outbound/github.ts";
import { httpsGovernance } from "../../outbound/github-budget.ts";
import { githubFetchTransport } from "../../outbound/github-fetch.ts";
import { ghCall } from "../../proc.ts";
import { currentMs } from "../../time.ts";

const offsetMs = Number(process.env.JIG_TEST_CLOCK_OFFSET_MS ?? "0");
if (Number.isFinite(offsetMs) && offsetMs !== 0) {
  const real = Temporal.Now.instant.bind(Temporal.Now);
  Temporal.Now.instant = () =>
    Temporal.Instant.fromEpochMilliseconds(real().epochMilliseconds + offsetMs);
}

const mode = process.env.JIG_TEST_MODE;
const token = process.env.GH_TOKEN ?? "";

if (mode === "fetch-graphql" || mode === "fetch-rest") {
  const replyMode = process.env.JIG_TEST_FETCH_REPLY ?? "ok";
  let fetches = 0;
  const transport = githubFetchTransport({
    fetch: async () => {
      fetches += 1;
      if (replyMode === "refuse") {
        return new Response(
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
        );
      }
      return Response.json(
        mode === "fetch-graphql"
          ? { data: { viewer: { login: "octocat" } } }
          : { number: 1 },
      );
    },
    token: () => token,
    credential: credentialKey("github", token),
    quotaOwner:
      httpsGovernance(token, process.env)?.owner ??
      credentialKey("github", token),
    governor: defaultGovernor(),
    record: () => {},
    wait: () => Promise.resolve(),
  });
  const call = {
    signal: new AbortController().signal,
    deadlineAt: currentMs() + 10_000,
  };
  const outcome =
    mode === "fetch-graphql"
      ? await transport.graphql({
          ...call,
          query: "query Viewer { viewer { login } }",
        })
      : await transport.rest({
          ...call,
          path: "repos/o/r/pulls/1",
        });
  console.log(
    JSON.stringify({
      ok: outcome.ok,
      fetches,
      failure: outcome.ok
        ? null
        : {
            code: outcome.failure.code,
            until: outcome.failure.until ?? null,
            reason: outcome.failure.reason,
          },
    }),
  );
} else if (mode === "gh") {
  const args = JSON.parse(process.env.JIG_TEST_GH_ARGS ?? "[]") as string[];
  const result = await ghCall(args, { env: process.env, timeoutSec: 10 });
  const failure = ghRunFailure(result);
  console.log(
    JSON.stringify({
      code: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      failure:
        failure === null
          ? null
          : {
              code: failure.code,
              until: failure.until ?? null,
              reason: failure.reason,
            },
    }),
  );
} else {
  console.error(`unknown JIG_TEST_MODE: ${String(mode)}`);
  process.exit(2);
}
