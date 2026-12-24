// Scope: how a GitHub read of the host's gh is sorted when it fails: a request
// limit named by gh's words or by the answer's status and headers, a lost
// answer or a fault of GitHub's, and every other refusal.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ghCall } from "../gh-calls.ts";
import { ToolFailed } from "./process.ts";
import {
  GitHubLimited,
  GitHubUnanswered,
  readGitHub,
} from "./request-limit.ts";

const scratch = mkdtempSync(join(tmpdir(), "jig-request-limit-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** A gh that prints `stdout`, says `stderr` and fails, as gh does. */
function failingGh(name: string, stdout: string, stderr: string): string {
  writeFileSync(join(scratch, `${name}.out`), stdout);
  writeFileSync(join(scratch, `${name}.err`), stderr);
  const program = join(scratch, name);
  writeFileSync(
    program,
    `#!/bin/sh\ncat '${program}.out'\ncat '${program}.err' >&2\nexit 1\n`,
  );
  chmodSync(program, 0o755);
  return program;
}

const read = (gh: string) =>
  readGitHub(
    gh,
    ghCall("followupIssueRead", { repo: "sample/widgets", item: "7" }),
    { signal: new AbortController().signal, timeoutMs: 10_000 },
    () => Temporal.Now.instant().epochMilliseconds,
  ).catch((error: unknown) => error);

test("a 403 that names the limit only by its headers is a request limit with its wait", async () => {
  const refused = await read(
    failingGh(
      "headers",
      "HTTP/2.0 403 Forbidden\r\nRetry-After: 30\r\n\r\n{}",
      "gh: Forbidden (HTTP 403)",
    ),
  );
  expect(refused).toBeInstanceOf(GitHubLimited);
  expect((refused as GitHubLimited).waitMs).toBe(30_000);
});

test("a 403 that names no limit stays a refusal", async () => {
  const refused = await read(
    failingGh(
      "forbidden",
      'HTTP/2.0 403 Forbidden\r\n\r\n{"message":"Resource not accessible by integration"}',
      "gh: Resource not accessible by integration (HTTP 403)",
    ),
  );
  expect(refused).toBeInstanceOf(ToolFailed);
  expect(refused).not.toBeInstanceOf(GitHubLimited);
  expect(refused).not.toBeInstanceOf(GitHubUnanswered);
});

test("a fault of GitHub's is a read that got no answer", async () => {
  const refused = await read(
    failingGh(
      "fault",
      "HTTP/2.0 502 Bad Gateway\r\n\r\n{}",
      "gh: Bad Gateway (HTTP 502)",
    ),
  );
  expect(refused).toBeInstanceOf(GitHubUnanswered);
});
