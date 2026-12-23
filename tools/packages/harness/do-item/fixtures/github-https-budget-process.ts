/**
 * One child process of the cross-process GitHub HTTPS / `gh` budget test:
 * uses the machine's real SQLite store under `HOME` (no `setForgeGovernor`),
 * runs either `httpTransport` (`JIG_TEST_MODE=https`) or `ghCall`
 * (`JIG_TEST_MODE=gh`), and prints the outcome as one JSON line.
 */
import { ghRunFailure } from "../../../../../plugin/shared/outbound/github.ts";
import { ghCall } from "../../../../../plugin/shared/proc.ts";
import {
  GitHubApiError,
  httpTransport,
} from "../../../../../packages/harness/src/shared/tracker/github/transport.ts";

const offsetMs = Number(process.env.JIG_TEST_CLOCK_OFFSET_MS ?? "0");
if (Number.isFinite(offsetMs) && offsetMs !== 0) {
  const real = Temporal.Now.instant.bind(Temporal.Now);
  Temporal.Now.instant = () =>
    Temporal.Instant.fromEpochMilliseconds(real().epochMilliseconds + offsetMs);
}

const mode = process.env.JIG_TEST_MODE;
const query = "query Viewer { viewer { login } }";

if (mode === "https") {
  const url = process.env.JIG_TEST_URL ?? "";
  const token = process.env.GH_TOKEN ?? "";
  try {
    const data = await httpTransport(url, token, fetch, process.env)(
      query,
      {},
      undefined,
      true,
    );
    console.log(JSON.stringify({ ok: true, data }));
  } catch (error) {
    console.log(
      JSON.stringify({
        ok: false,
        isGitHubApiError: error instanceof GitHubApiError,
        code: error instanceof GitHubApiError ? error.code : null,
        until: error instanceof GitHubApiError ? (error.until ?? null) : null,
        sent: error instanceof GitHubApiError ? error.sent : null,
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  }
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
