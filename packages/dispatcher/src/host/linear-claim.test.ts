// Scope: how a throttled pickup paces its tries.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LinearRateLimited } from "../publisher/problem.ts";
import type { Grant } from "./hub.ts";
import { LinearClaimDeferred, retryLinearClaim } from "./linear-claim.ts";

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
