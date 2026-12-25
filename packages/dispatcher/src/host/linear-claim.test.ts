// Scope: how a throttled pickup paces its tries, on Linear and on GitHub.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LinearRateLimited } from "../publisher/problem.ts";
import type { Grant } from "./hub.ts";
import {
  freeEnd,
  LinearClaimDeferred,
  retryLinearClaim,
} from "./linear-claim.ts";
import { ToolFailed } from "./process.ts";
import { GitHubLimited, GitHubUnanswered } from "./request-limit.ts";

const now = () => Temporal.Now.instant().epochMilliseconds;
const within = (ms: number) => ({
  grant: { endsAtMs: now() + ms } as Grant,
  now,
  signal: new AbortController().signal,
});

test("a claim that needs several requests ends although Linear names the wait for one", async () => {
  let free = 0;
  let since = performance.now();
  /** One request comes free every 400 ms, as in a leaky bucket. */
  const request = () => {
    const at = performance.now();
    free += (at - since) / 400;
    since = at;
    if (free < 1) throw new LinearRateLimited(400);
    free -= 1;
  };
  const claimed = retryLinearClaim(within(12_000), async () => {
    for (let requests = 0; requests < 4; requests += 1) request();
    return "claimed";
  });
  expect(await claimed).toBe("claimed");
}, 15_000);

test("a waiting claim ends soon after the host is paused", async () => {
  const directory = mkdtempSync(join(tmpdir(), "jig-claim-pause-"));
  const pauseFile = join(directory, "paused");
  const startedAt = performance.now();
  setTimeout(() => writeFileSync(pauseFile, ""), 100);
  try {
    await expect(
      retryLinearClaim({ ...within(60_000), pauseFile }, async () => {
        throw new LinearRateLimited(30_000);
      }),
    ).rejects.toBeInstanceOf(LinearClaimDeferred);
    expect(performance.now() - startedAt).toBeLessThan(5_000);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}, 15_000);

const gitHubFailed = (stderr: string) =>
  new ToolFailed(`gh failed: ${stderr}`, { code: 1, stderr });

test("a pickup's GitHub read that a rate limit or a fault of GitHub's refused is asked again within the lease", async () => {
  const refusals = [
    new GitHubLimited(gitHubFailed("API rate limit exceeded (HTTP 429)"), 300),
    new GitHubUnanswered(gitHubFailed("HTTP 502: Bad Gateway")),
    new GitHubUnanswered(gitHubFailed("read: connection reset by peer")),
  ];
  const startedAt = performance.now();
  const read = await retryLinearClaim(within(60_000), async () => {
    const refusal = refusals.shift();
    if (refusal) throw refusal;
    return "read";
  });
  expect(read).toBe("read");
  expect(refusals).toEqual([]);
  expect(performance.now() - startedAt).toBeGreaterThanOrEqual(300);
}, 30_000);

test("a GitHub read refused until the lease ends gives the attempt back for free", async () => {
  const startedAt = performance.now();
  const ended = await retryLinearClaim(within(1_500), async () => {
    throw new GitHubUnanswered(gitHubFailed("HTTP 503: Service Unavailable"));
  }).catch((error: unknown) => error);
  expect(ended).toBeInstanceOf(LinearClaimDeferred);
  expect(freeEnd(ended as LinearClaimDeferred)).toBe("tracker-rate-limited");
  expect(performance.now() - startedAt).toBeGreaterThanOrEqual(1_000);
}, 15_000);

test("any other failure of a GitHub read is not asked again", async () => {
  let reads = 0;
  await expect(
    retryLinearClaim(within(60_000), async () => {
      reads += 1;
      throw gitHubFailed("HTTP 404: Not Found");
    }),
  ).rejects.toBeInstanceOf(ToolFailed);
  expect(reads).toBe(1);
});
