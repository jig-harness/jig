// Scope: how a GitHub read of the host's gh is sorted when it fails: a request
// limit named by gh's words or by the answer's status and headers, a lost
// answer or a fault of GitHub's, and every other refusal.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubRefusal } from "@jig/protocol/enrollment-failure";
import { ghCall } from "../gh-calls.ts";
import { Unanswered } from "../publisher/problem.ts";
import { ProgramFailed, ToolFailed } from "./process.ts";
import {
  GitHubLimited,
  GitHubUnanswered,
  trackerReadFailure,
  readGitHub,
  RequestLimited,
  untilReadable,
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

/** A gh that never answers. */
function hangingGh(): string {
  const program = join(scratch, "hanging");
  writeFileSync(program, "#!/bin/sh\nexec sleep 30\n");
  chmodSync(program, 0o755);
  return program;
}

const readHanging = (signal: AbortSignal, timeoutMs: number) =>
  readGitHub(
    hangingGh(),
    ghCall("followupIssueRead", { repo: "sample/widgets", item: "7" }),
    { signal, timeoutMs },
    () => Temporal.Now.instant().epochMilliseconds,
  ).catch((error: unknown) => error);

test.each<readonly [string, () => readonly [AbortSignal, number]]>([
  ["its own", () => [new AbortController().signal, 200]],
  [
    "its caller's",
    () => [
      AbortSignal.any([new AbortController().signal, AbortSignal.timeout(200)]),
      10_000,
    ],
  ],
])(
  "a read that hangs until %s deadline is a read that got no answer",
  async (_whose, limits) => {
    expect(await readHanging(...limits())).toBeInstanceOf(GitHubUnanswered);
  },
);

test("a read that the host stopped is not a read without an answer", async () => {
  const stop = new AbortController();
  const stopped = readHanging(stop.signal, 10_000);
  stop.abort("host-shutdown");
  const error = await stopped;
  expect(error).toBeInstanceOf(ToolFailed);
  expect(error).not.toBeInstanceOf(GitHubUnanswered);
});

test.each([
  [
    "no answer of Linear's leaves the evidence unread",
    new Unanswered("?"),
    true,
  ],
  ["another failure is one", new Error("Linear token file"), false],
  ["and a refusal stays", new ProgramFailed("No such team"), false],
])("%s", (_, error, isLimited) => {
  const read = untilReadable(() => Promise.reject(trackerReadFailure(error)));
  const failure = expect(read).rejects;
  return isLimited
    ? failure.toBeInstanceOf(RequestLimited)
    : failure.not.toBeInstanceOf(RequestLimited);
});

test.each(["rate-limited", "hub-busy"] as const)(
  "untilReadable preserves the waiting time of a %s Hub refusal",
  async (code) => {
    const withWait = await untilReadable(() =>
      Promise.reject(new HubRefusal(code, `Hub ${code}`, 90_000)),
    ).catch((error: unknown) => error);
    expect(withWait).toBeInstanceOf(RequestLimited);
    expect((withWait as RequestLimited).waitMs).toBe(90_000);

    const withoutWait = await untilReadable(() =>
      Promise.reject(new HubRefusal(code, `Hub ${code}`)),
    ).catch((error: unknown) => error);
    expect(withoutWait).toBeInstanceOf(RequestLimited);
    expect((withoutWait as RequestLimited).waitMs).toBeUndefined();
  },
);

test("untilReadable leaves stale-revision as a Hub refusal", async () => {
  const stale = await untilReadable(() =>
    Promise.reject(new HubRefusal("stale-revision", "changed")),
  ).catch((error: unknown) => error);
  expect(stale).toBeInstanceOf(HubRefusal);
  expect(stale).not.toBeInstanceOf(RequestLimited);
});
