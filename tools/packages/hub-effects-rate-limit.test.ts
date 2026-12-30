// Scope: on the real Hub and ledger, a write that a request limit refused
// costs its effect no try, and the next try is admitted; any other refusal
// spends one, until a person decides.
import { expect, test } from "bun:test";
import { MAX_TRIES } from "../../packages/dispatcher/src/effects/ledger.ts";
import { rateRefusal } from "../../packages/dispatcher/src/effects/rate-refusal.ts";
import { GitHubRateLimited } from "../../packages/dispatcher/src/publisher/problem.ts";
import {
  attemptOnHub,
  opened,
  pullRequest,
  push,
  pushed,
} from "./hub-effects-fixture.ts";

/** An attempt whose branch is pushed, on its way to the pull request. */
async function pushedAttempt() {
  const on = await attemptOnHub();
  using ledger = on.open();
  expect(
    await ledger.perform(on.lease, push, async () => ({ applied: pushed })),
  ).toMatchObject({ state: "applied", reported: true });
  return on;
}

test("a pull request that GitHub's rate limit refused more often than an effect has tries is still opened", async () => {
  await using on = await pushedAttempt();
  using ledger = on.open();
  // A REST limit names its status; a GraphQL one comes with status 200.
  const limits = [429, 403, undefined] as const;
  for (let tried = 0; tried <= MAX_TRIES; tried += 1) {
    const refused = await ledger.perform(on.lease, pullRequest, async () => {
      throw new GitHubRateLimited(limits[tried % limits.length], 60_000);
    });
    expect(refused).toMatchObject({ state: "refused", reported: true });
    expect(rateRefusal("proof" in refused ? refused.proof : null)).toBe(true);
  }
  expect(
    await ledger.perform(on.lease, pullRequest, async () => ({
      applied: opened,
    })),
  ).toMatchObject({ state: "applied", reported: true });
});

test("a pull request that GitHub refused for another reason spends its tries and waits for a person", async () => {
  await using on = await pushedAttempt();
  using ledger = on.open();
  for (let tried = 0; tried < MAX_TRIES; tried += 1)
    expect(
      await ledger.perform(on.lease, pullRequest, async () => ({
        refused: {
          kind: "forge-http-rejected",
          httpStatus: 403,
          refusedAtMs: 1,
          reason: "GitHub answered 403",
        },
      })),
    ).toMatchObject({ state: "refused", reported: true });
  expect(
    await ledger.perform(on.lease, pullRequest, async () => ({
      applied: opened,
    })),
  ).toEqual({ state: "waiting-for-person", tries: MAX_TRIES });
});
